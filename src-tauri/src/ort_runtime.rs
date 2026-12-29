//! Lazy loading of the bundled ONNX Runtime shared library.
//!
//! `ort` is built with `load-dynamic`: no ONNX Runtime code is linked into the
//! executable. The official Microsoft library (staged by
//! `scripts/fetch-onnxruntime.mjs` and bundled next to the app) is loaded the
//! first time a local ONNX model is used. The previously linked static build
//! contained BMI2/AVX2 code that crashed the app at launch on CPUs without
//! those extensions (issue #6).
//!
//! Platform library names:
//!   - Windows:  `onnxruntime.dll` (bundled next to the executable)
//!   - macOS:    `libonnxruntime.dylib` (bundled in `Contents/Resources`)
//!   - Linux:    `libonnxruntime.so` (bundled in `/usr/lib/LasX`, or
//!     `$APPDIR/usr/lib/LasX` in the AppImage)

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Absolute candidate paths to the ONNX Runtime shared library, in priority order.
fn library_candidates(exe_dir: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    #[cfg(target_os = "windows")]
    {
        // Absolute paths on purpose: Windows 11 ships an older onnxruntime.dll in System32.
        candidates.push(exe_dir.join("onnxruntime.dll"));
    }

    #[cfg(target_os = "macos")]
    {
        // Bundled .app layout: Contents/MacOS/<exe> → Contents/Resources/libonnxruntime.dylib
        candidates.push(exe_dir.join("../Resources/libonnxruntime.dylib"));
        // A portable installation can also place the library beside the executable.
        candidates.push(exe_dir.join("libonnxruntime.dylib"));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // Bundled layout (deb, rpm and AppImage alike): <prefix>/bin/<exe> →
        // <prefix>/lib/LasX/libonnxruntime.so, Tauri's resource directory.
        candidates.push(exe_dir.join("../lib/LasX/libonnxruntime.so"));
        // Existing packages may still use the original resource directory.
        candidates.push(exe_dir.join("../lib/NexQ/libonnxruntime.so"));
        // A portable installation can also place the library beside the executable.
        candidates.push(exe_dir.join("libonnxruntime.so"));
    }

    // Only debug builds may use the fetch script's staging directory. A
    // distributed binary must never load a library from the builder's checkout.
    #[cfg(debug_assertions)]
    if let Some(name) = candidates.last().and_then(|p| p.file_name()) {
        candidates.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("ort").join(name));
    }
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_search_is_relative_to_the_installed_application() {
        let bin = Path::new("install").join("bin");
        let paths = library_candidates(&bin);
        assert!(!paths.is_empty());
        let installed = paths.len() - usize::from(cfg!(debug_assertions));
        assert!(installed > 0);
        assert!(paths[..installed].iter().all(|path| path.starts_with(&bin)));
        assert!(paths.iter().any(|path| path.parent() == Some(bin.as_path())));
        #[cfg(debug_assertions)]
        assert!(paths.last().unwrap().starts_with(Path::new(env!("CARGO_MANIFEST_DIR")).join("ort")));
    }
}

/// Load the bundled ONNX Runtime library. Must be called before any other `ort`
/// API. Safe to call repeatedly; the outcome of the first call is cached.
pub fn ensure_loaded() -> Result<(), String> {
    static INIT: OnceLock<Result<(), String>> = OnceLock::new();
    INIT.get_or_init(|| {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Cannot locate executable: {}", e))?;
        let exe_dir = exe
            .parent()
            .ok_or("Executable has no parent directory")?;

        let candidates = library_candidates(exe_dir);
        let library = candidates
            .iter()
            .find(|p| p.exists())
            .cloned()
            .ok_or_else(|| {
                let searched = candidates
                    .iter()
                    .map(|p| p.display().to_string())
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(
                    "ONNX Runtime not found. Looked in: {} — reinstall LasX to restore it",
                    searched
                )
            })?;

        ort::init_from(&library)
            .map_err(|e| format!("Failed to load ONNX Runtime from {}: {}", library.display(), e))?
            .commit();
        log::info!("ONNX Runtime loaded from {}", library.display());
        Ok(())
    })
    .clone()
}
