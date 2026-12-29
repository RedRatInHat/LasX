# Building a LasX community preview

RedRatInHat publishes [LasX previews](https://github.com/RedRatInHat/LasX/releases) from the integrated fork.[^source] Build from the tag you intend to distribute and label the package with the LasX name and target platform.

Start with the [development prerequisites](../../CONTRIBUTING.md) and the exact release commit. Use a fresh Cargo target directory. Run `npm ci` and stage the matching ONNX Runtime with `node scripts/fetch-onnxruntime.mjs`. The CUDA backend is an optional local install. Keep models, account data and runtime profiles outside the package.

## Build paths

Apply the following settings to the whole build, including dependencies. Use the actual absolute paths from your environment for the placeholders.

* Rust — add `--remap-path-prefix=<home>=/builder`, `--remap-path-prefix=<checkout>=/src`, `--remap-path-prefix=<target>=/target` and `-C strip=debuginfo` to the existing compiler options. Map the build scratch directory too. On Windows include both slash forms and preserve the project's static CRT setting. Use `CARGO_ENCODED_RUSTFLAGS` with one argument per unit separator when paths contain spaces.
* MSVC — use `/experimental:deterministic` and `/pathmap:<path>=<alias>` in `CL` for the same roots. Pass `-C link-arg=/PDBALTPATH:%_PDB%` to rustc. Keep symbols outside the installer.
* GCC or Clang — append `-ffile-prefix-map=<path>=<alias>` to both `CFLAGS` and `CXXFLAGS`. Use a clean native build cache to avoid shipping objects compiled with previous paths.

## Package and verify

From the repository root, use `npm run tauri -- build --config docs/fork/manual-updates.json --bundles nsis --no-sign` on Windows or select `--bundles deb` for Linux. When using separate compilation and packaging steps, pass the same JSON through `TAURI_CONFIG` at compile time and to the bundler. The explicit empty feed disables upstream update checks for this distribution.

Extract the package in a temporary directory. Verify the executable and runtime libraries against the inputs, include the license and third-party notices, and search all payloads for original paths and user identifiers in UTF-8 and UTF-16. Check the extracted application's runtime loading and Library import with an isolated data directory. Publish SHA-256 checksums of the final packages. Label unsigned builds and the Linux runtime requirements explicitly.

[^source]: LasX is based on [NexQ](https://github.com/naxhq/NexQ). The original project maintains its own [release channel](https://github.com/naxhq/NexQ/releases). Keep its copyright and MIT permission notice with each distribution.
