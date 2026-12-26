"""Local GigaAM CUDA worker. Only the explicit --install command uses the network."""

import hashlib
import json
import struct
import sys
from pathlib import Path

# Pin every file before passing a checkpoint to torch.load.
FILES = {
    "v4_rnnt.ckpt": "3b44d3f09af3619e5a36efa86debc2807158e077457d41f683b9155ca7bd5f19",
    "v4_rnnt_raw_tokenizer.model": "dcbe2598d1b374065091832970593a06065d498a43fbb1787de73e180d0556bc",
    "v4_rnnt_e2e_tokenizer.model": "f547bcb38e071694ef1ddb25d9d40c86b4ab88cd0b16ab9fd52f27dd52c48e39",
    "multilingual_v2_rnnt.ckpt": "dc962fb3c9f975bf3add59820a516256aa6f8dac29d4d2274120f6b2df360464",
    "multilingual_v2_rnnt_raw_tokenizer.model": "c51fe228b747218891e3facdaeda12957065f4238452c377f38f76d3c2d4c423",
    "multilingual_v2_rnnt_e2e_tokenizer.model": "3b049685e51a893350452f31613b47f4bd7640857f53facdf32266de82df3c0a",
}


def verify(path, digest):
    with path.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != digest:
            raise ValueError(f"Invalid checksum for {path.name}")


def install(root):
    import shutil
    import urllib.request

    root.mkdir(exist_ok=True, parents=True)
    for name, digest in FILES.items():
        path = root / name
        if not path.exists():
            part = path.with_suffix(path.suffix + ".part")
            url = "https://cdn.chatwm.opensmodel.sberdevices.ru/GigaAM/" + name
            with urllib.request.urlopen(url, timeout=90) as src, part.open("wb") as dst:
                shutil.copyfileobj(src, dst)
            verify(part, digest)
            part.rename(path)
        verify(path, digest)
        print("Verified", name, flush=True)


class Recognizer:
    def __init__(self, root, final_model, interval, language):
        import gigaam
        import torch
        from gigaam.streaming import GigaAMStreaming

        if not torch.cuda.is_available():
            raise RuntimeError("CUDA unavailable")
        torch.set_num_threads(1)
        self.torch = torch

        def load(name):
            for filename, digest in FILES.items():
                if filename.startswith(name):
                    verify(root / filename, digest)
            # A local checkpoint path also resolves both tokenizers locally.
            model = gigaam.load_model(
                str(root / (name + ".ckpt")), device="cuda", fp16_encoder=True, use_flash=False
            )
            # NexQ only consumes punctuated E2E output. Skip the independent raw RNN-T decoder.
            del model.heads["raw"]
            return model

        live = load("v4_rnnt")
        self.stream = GigaAMStreaming(live, future_context_ms=interval)
        self.model = live if final_model == "v4" else load("multilingual_v2_rnnt")
        # A Russian-only language tag makes the multilingual head transliterate
        # English identifiers. Preserve NexQ's Russian metadata, allow both vocabularies.
        self.language = None if final_model == "v4" else {"ru": "ru-en", "en": "en"}.get(language)
        self.draft = ""

    def transcribe(self, pcm, final):
        import numpy as np

        torch = self.torch
        with torch.inference_mode():
            wave = torch.from_numpy(np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768)
            if not final:
                self.draft += self.stream.transcribe_partial(wave)["e2e"].text
                return self.draft.strip()

            # Explicit full utterance, including the tail not sent to the streaming encoder.
            # No streaming state or right-context limit on this forward pass.
            self.stream.reset_state()
            self.draft = ""
            if not wave.numel() or not wave.any():
                return ""
            if wave.numel() < 4000:
                wave = torch.nn.functional.pad(wave, (0, 4000 - wave.numel()))
            lengths = torch.tensor([wave.numel()], device="cuda")
            encoded, lengths = self.model.forward(wave[None].cuda(), lengths, language=self.language)
            return self.model.decode(encoded, lengths)["e2e"][0].strip()


def serve(root, model, interval, language):
    # Reserve stdout for one JSON string per request, even if a dependency prints.
    pipe = sys.stdout
    sys.stdout = sys.stderr
    recognizer = Recognizer(root, model, interval, language)
    silence = bytes(2 * 16 * (interval + 40))
    recognizer.transcribe(silence, False)
    recognizer.transcribe(b"\x01\x00" + silence, True)
    print('"ready"', file=pipe, flush=True)
    source = sys.stdin.buffer
    while header := source.read(5):
        final, size = struct.unpack("<BI", header)
        if final > 1 or size > 32_000 * 22 or size % 2:
            raise ValueError("Invalid audio frame")
        pcm = source.read(size)
        if len(pcm) != size:
            return
        text = recognizer.transcribe(pcm, final)
        print(json.dumps(text), file=pipe, flush=True)


if __name__ == "__main__":
    if sys.argv[1] == "--install":
        install(Path(sys.argv[2]))
    else:
        serve(Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]), sys.argv[4])
