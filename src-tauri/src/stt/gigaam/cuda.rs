//! Optional local two-pass decoder. Each capture side owns its process and audio.
//! The ordinary ONNX stream stays available during CUDA startup and on failure.
use super::Stream;
use serde::{Deserialize, Serialize};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CudaModel {
    V4,
    MultilingualV2,
}

pub(super) type Warn = Arc<dyn Fn() + Send + Sync>;
const WORKER: &str = include_str!("../gigaam_cuda.py");
const START_TIMEOUT: Duration = Duration::from_secs(45);
const STEP_TIMEOUT: Duration = Duration::from_secs(4);
const PRE_ROLL: usize = 3 * 16_000;

struct Worker {
    child: Child,
    requests: mpsc::SyncSender<Vec<u8>>,
    replies: mpsc::Receiver<String>,
    started: Instant,
    ready: bool,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Worker {
    fn start(model: CudaModel, ms: u32, language: &str) -> io::Result<Self> {
        let root = match std::env::var_os("NEXQ_CUDA_STT_HOME") {
            Some(path) => PathBuf::from(path),
            None => std::env::current_exe()?.with_file_name("cuda-stt"),
        };
        let python = if cfg!(windows) {
            "venv/Scripts/python.exe"
        } else {
            "venv/bin/python"
        };
        let mut command = Command::new(root.join(python));
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .args(["-I", "-B", "-u", "-X", "utf8", "-c", WORKER])
            .arg(root.join("models"))
            .arg(match model {
                CudaModel::V4 => "v4",
                CudaModel::MultilingualV2 => "multilingual_v2",
            })
            .arg(ms.to_string())
            .arg(language)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let (requests, rx) = mpsc::sync_channel::<Vec<u8>>(1);
        let (tx, replies) = mpsc::sync_channel(1);
        let worker = Self {
            child,
            requests,
            replies,
            started: Instant::now(),
            ready: false,
        };
        // Bound both pipe reads and writes. On a stalled driver the decoder thread
        // can terminate the worker without waiting for the pipe to drain.
        thread::Builder::new()
            .name("gigaam-cuda-io".into())
            .spawn(move || loop {
                let mut line = String::new();
                if output.by_ref().take(64 * 1024).read_line(&mut line).is_err() || !line.ends_with('\n') {
                    break;
                }
                let Ok(text) = serde_json::from_str::<String>(&line) else {
                    break;
                };
                if tx.send(text).is_err() {
                    break;
                }
                let Ok(frame) = rx.recv() else { break };
                if input.write_all(&frame).is_err() {
                    break;
                }
            })?;
        Ok(worker)
    }

    fn poll_ready(&mut self) -> Result<bool, &'static str> {
        if !self.ready {
            match self.replies.try_recv() {
                Ok(message) if message == "ready" => {
                    self.ready = true;
                    log::info!("GigaAM CUDA ready in {} ms", self.started.elapsed().as_millis());
                }
                Err(mpsc::TryRecvError::Empty) if self.started.elapsed() < START_TIMEOUT => return Ok(false),
                _ => return Err("worker failed to initialize"),
            }
        }
        Ok(true)
    }

    fn decode(&self, pcm: &[i16], final_chunk: bool) -> Result<String, &'static str> {
        let size = std::mem::size_of_val(pcm);
        let mut frame = Vec::with_capacity(5 + size);
        frame.push(u8::from(final_chunk));
        frame.extend_from_slice(&(size as u32).to_le_bytes());
        frame.extend(pcm.iter().flat_map(|v| v.to_le_bytes()));
        self.requests.try_send(frame).map_err(|_| "worker disconnected")?;
        self.replies
            .recv_timeout(STEP_TIMEOUT)
            .map_err(|_| "worker stopped or timed out")
    }
}

struct Pass {
    worker: Worker,
    warn: Warn,
    step: usize,
    // Keep the whole utterance for full context, including a bounded prefix before the first word.
    audio: Vec<i16>,
    sent: usize,
    draft: String,
}

impl Pass {
    fn append(&mut self, pcm: &[i16], has_words: bool) {
        self.audio.extend_from_slice(pcm);
        if !has_words && self.audio.len() > PRE_ROLL + 16_000 {
            let drop = self.audio.len() - PRE_ROLL;
            self.audio.drain(..drop);
            self.sent = self.sent.saturating_sub(drop);
        }
    }

    fn step(&mut self, final_chunk: bool) -> Result<Option<String>, &'static str> {
        if !self.worker.poll_ready()? {
            return Ok(None);
        }
        if final_chunk {
            if self.audio.is_empty() {
                return Ok(Some(String::new()));
            }
            let text = self.worker.decode(&self.audio, true)?;
            self.audio.clear();
            self.sent = 0;
            let draft = std::mem::take(&mut self.draft);
            return Ok(Some(if text.is_empty() { draft } else { text }));
        }
        if self.audio.len() - self.sent >= self.step {
            self.draft = self.worker.decode(&self.audio[self.sent..], false)?;
            self.sent = self.audio.len();
        }
        Ok(Some(self.draft.clone()))
    }
}

pub(super) struct Decoder {
    cpu: Stream,
    pass: Option<Pass>,
}

impl Decoder {
    pub(super) fn new(cpu: Stream, config: Option<(CudaModel, Warn)>, ms: u32, language: &str) -> Self {
        let pass = config.and_then(|(model, warn)| match Worker::start(model, ms, language) {
            Ok(worker) => Some(Pass {
                worker,
                warn,
                step: ms as usize * 16,
                audio: vec![],
                sent: 0,
                draft: String::new(),
            }),
            Err(e) => {
                log::warn!("GigaAM CUDA start failed ({:?}), using local ONNX", e.kind());
                warn();
                None
            }
        });
        Self { cpu, pass }
    }

    pub(super) fn accept(&mut self, pcm: &[i16], final_chunk: bool, previous: &str) -> Result<String, String> {
        if let Some(pass) = self.pass.as_mut() {
            pass.append(pcm, !previous.is_empty());
            match pass.step(final_chunk) {
                Ok(Some(text)) => {
                    // During the handover a CPU draft may precede the first GPU packet.
                    return Ok(if text.is_empty() { previous.to_owned() } else { text });
                }
                Ok(None) => {
                    if final_chunk {
                        pass.audio.clear();
                    }
                }
                Err(reason) => {
                    log::warn!("GigaAM CUDA {reason}, continuing on local ONNX");
                    let pass = self.pass.take().unwrap();
                    (pass.warn)();
                    // Replay exactly once, even if the loss happened midway through a packet.
                    self.cpu.reset()?;
                    self.cpu.accept(&pass.audio, final_chunk)?;
                    let text = self.cpu.text();
                    return Ok(if text.is_empty() { previous.to_owned() } else { text });
                }
            }
        }
        self.cpu.accept(pcm, final_chunk)?;
        Ok(self.cpu.text())
    }

    pub(super) fn reset(&mut self) -> Result<(), String> {
        self.cpu.reset()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    use super::super::{AudioChunk, GigaAmSTT, STTProvider};
    use tokio::sync::mpsc as async_mpsc;

    #[test]
    fn only_cuda_defers_meeting_save_for_the_corrected_last_line() {
        let mut provider = GigaAmSTT::new();
        assert!(!provider.transcribes_after_stop());
        provider.set_cuda(CudaModel::V4, || {});
        assert!(provider.transcribes_after_stop());
    }

    #[test]
    #[ignore = "requires CUDA, NEXQ_CUDA_STT_HOME, NEXQ_GIGAAM_SMOKE_DIR and two short NEXQ_CUDA_TEST_PCM{,_2} speech clips"]
    fn dual_cuda_emits_one_final_per_turn_and_flushes_on_stop() {
        dual_cuda_transcripts();
    }

    pub(crate) fn dual_cuda_transcripts() -> Vec<crate::stt::segment_accumulator::AccumulatorOutput> {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let dir = PathBuf::from(std::env::var_os("NEXQ_GIGAAM_SMOKE_DIR").unwrap());
        let read = |key: &str| -> Vec<i16> {
            std::fs::read(std::env::var_os(key).unwrap())
                .unwrap()
                .chunks_exact(2)
                .map(|v| i16::from_le_bytes([v[0], v[1]]))
                .collect()
        };
        let clips = [read("NEXQ_CUDA_TEST_PCM"), read("NEXQ_CUDA_TEST_PCM_2")];
        let fallback = Arc::new(AtomicUsize::new(0));
        let silence = super::super::SilenceThreshold::default();
        silence.set_ms(500);
        let side = |model| {
            let counter = fallback.clone();
            let mut p = GigaAmSTT::with_context_ms(320);
            p.set_silence_threshold(silence.clone());
            p.set_model_dir(dir.clone());
            p.set_cuda(model, move || {
                counter.fetch_add(1, Ordering::SeqCst);
            });
            p
        };
        let mut you = side(if std::env::var_os("NEXQ_TEST_BOTH_MULTILINGUAL").is_some() {
            CudaModel::MultilingualV2
        } else {
            CudaModel::V4
        });
        let mut them = side(CudaModel::MultilingualV2);
        let (y, yr) = async_mpsc::channel(256);
        let (t, tr) = async_mpsc::channel(256);
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(async {
                let (a, b) = tokio::join!(you.start_stream(y), them.start_stream(t));
                a.unwrap();
                b.unwrap();
                // Pre-roll silence exercises the asynchronous switch while both models warm up.
                let now = std::time::Instant::now();
                let n = clips[0].len().max(clips[1].len()).div_ceil(160);
                let repeat = 1500 + n + 220;
                for tick in 0..repeat + n {
                    let ms = tick as u64 * 10;
                    if let Some(wait) = std::time::Duration::from_millis(ms).checked_sub(now.elapsed()) {
                        std::thread::sleep(wait);
                    }
                    let packet = |i: usize| {
                        let pos = tick.checked_sub(if tick >= repeat { repeat } else { 1500 });
                        let mut data = vec![0; 160];
                        if let Some(slice) = pos.and_then(|j| clips[i].get(j * 160..)) {
                            let len = slice.len().min(160);
                            data[..len].copy_from_slice(&slice[..len]);
                        }
                        AudioChunk {
                            pcm_data: data,
                            // Model a long pause on the capture clock without sleeping 90 seconds.
                            timestamp_ms: if tick >= repeat {
                                244_000 + (tick - repeat) as u64 * 10 + 10
                            } else {
                                139_000 + ms + 10
                            },
                            source: if i == 0 {
                                crate::audio::AudioSource::Mic
                            } else {
                                crate::audio::AudioSource::System
                            },
                            is_speech: false,
                        }
                    };
                    // On You, mute immediately after speech: no silence packets
                    // before the clock jump. Them keeps the continuous VAD path.
                    if tick < 1500 + n || tick >= repeat {
                        you.feed_audio(packet(0)).await.unwrap();
                    }
                    them.feed_audio(packet(1)).await.unwrap();
                }
                let (a, b) = tokio::join!(you.stop_stream(), them.stop_stream());
                a.unwrap();
                b.unwrap();
                assert_eq!((you.dropped_chunks, them.dropped_chunks), (0, 0));
                assert_eq!(fallback.load(Ordering::SeqCst), 0);
                let mut first = Vec::new();
                for mut rx in [yr, tr] {
                    let mut paragraphs = crate::stt::segment_accumulator::SegmentAccumulator::new(3_000);
                    let mut rows = std::collections::BTreeMap::new();
                    let mut finals = 0;
                    let mut interim = 0;
                    while let Ok(result) = rx.try_recv() {
                        assert_eq!(result.segment_id, Some(format!("gigaam_{finals}")));
                        assert_eq!(result.language.as_deref(), Some("ru"));
                        let expected = if finals == 0 { 154_000 } else { 244_000 };
                        assert!(result.timestamp_ms.abs_diff(expected) < 2_000,
                                "expected turn near {expected}, received {}", result.timestamp_ms);
                        assert!(result.duration_ms.is_some_and(|d| d < 15_000));
                        assert!(!result.text.is_empty());
                        if result.is_final {
                            assert!(interim > 0);
                            finals += 1;
                            interim = 0;
                        } else {
                            interim += 1;
                        }
                        for row in paragraphs.feed_result(result) {
                            if row.is_final {
                                if rows.is_empty() {
                                    first.push(row.clone());
                                }
                                rows.insert(row.id, row.timestamp_ms);
                            }
                        }
                    }
                    let times = rows.into_values().collect::<Vec<_>>();
                    assert_eq!(times.len(), 2);
                    assert!(times[0].abs_diff(154_000) < 2_000 && times[1].abs_diff(244_000) < 2_000);
                    println!("NexQ-E2E paragraphs (ms): {times:?}");
                    assert_eq!((finals, interim), (2, 0));
                }
                assert_eq!(first.len(), 2);
                assert_ne!(first[0].text, first[1].text, "different speech on the two channels");
                first
            })
    }

    #[test]
    fn model_setting_has_only_two_valid_wire_values() {
        for (model, value) in [(CudaModel::V4, "v4"), (CudaModel::MultilingualV2, "multilingual_v2")] {
            let json = serde_json::to_value(model).unwrap();
            assert_eq!(json, value);
            assert_eq!(serde_json::from_value::<CudaModel>(json).unwrap(), model);
        }
        assert!(serde_json::from_str::<CudaModel>(r#""unknown""#).is_err());
    }

    #[test]
    #[ignore = "requires CUDA, NEXQ_CUDA_STT_HOME, NEXQ_GIGAAM_SMOKE_DIR and NEXQ_CUDA_TEST_PCM (16 kHz mono s16le)"]
    fn real_cuda_passes_and_mid_stream_failure() {
        let dir = PathBuf::from(std::env::var_os("NEXQ_GIGAAM_SMOKE_DIR").unwrap());
        let pcm = std::fs::read(std::env::var_os("NEXQ_CUDA_TEST_PCM").unwrap()).unwrap();
        let clip: Vec<i16> = pcm.chunks_exact(2).map(|v| i16::from_le_bytes([v[0], v[1]])).collect();
        assert!(clip.len() > 16_000 && clip.len() < 15 * 16_000);
        let (tx, warnings) = mpsc::channel();
        for model in [CudaModel::V4, CudaModel::MultilingualV2] {
            let warn = tx.clone();
            let mut decoder = Decoder::new(
                Stream::new(&dir, 320).unwrap(),
                Some((model, Arc::new(move || warn.send(()).unwrap()))),
                320,
                "ru",
            );
            let pass = decoder.pass.as_mut().unwrap();
            while !pass.worker.poll_ready().unwrap() {
                thread::sleep(Duration::from_millis(50));
            }
            println!("{model:?} ready after {:?}", pass.worker.started.elapsed());
            for _ in 0..1_000 {
                pass.append(&[0; 160], false);
            }
            assert!(pass.audio.len() <= PRE_ROLL + 16_000);
            pass.audio.clear();
            let mut text = String::new();
            for piece in clip.chunks(160) {
                text = decoder.accept(piece, false, &text).unwrap();
            }
            assert!(!text.is_empty());
            let now = Instant::now();
            let final_text = decoder.accept(&[], true, &text).unwrap();
            println!(
                "{model:?} draft {} chars, final {} chars, second pass {:?}",
                text.len(),
                final_text.len(),
                now.elapsed()
            );
            assert!(!final_text.is_empty());
            assert!(decoder.pass.as_ref().unwrap().audio.is_empty());
            assert!(warnings.try_recv().is_err());
            decoder.reset().unwrap();
            let split = clip.len() / 2;
            let draft = decoder.accept(&clip[..split], false, "").unwrap();
            decoder.pass.as_mut().unwrap().worker.child.kill().unwrap();
            let fallback = decoder.accept(&clip[split..], true, &draft).unwrap();
            assert!(decoder.pass.is_none());
            assert!(warnings.try_recv().is_ok());
            let mut cpu = Stream::new(&dir, 320).unwrap();
            cpu.accept(&clip, true).unwrap();
            assert_eq!(fallback, cpu.text());
            assert!(!fallback.is_empty());
        }
    }
}
