//! Explicit maintenance batch. Never walk a directory or infer a workspace
//! from its display name or the installation layout.
use crate::commands::{context_commands, rag_commands, workspace_commands};
use crate::workspace::types::ItemKind;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use tauri::Manager;

type Error = Box<dyn std::error::Error + Send + Sync>;

pub(crate) struct Batch {
    workspace: Option<String>,
    root: PathBuf,
    files: Vec<PathBuf>,
}

pub(crate) fn from_command_line() -> Option<Result<Batch, Error>> {
    let mut args = std::env::args_os().skip(1);
    let flag = args.next()?;
    let (workspace, root) = if flag == OsStr::new("--index-library") {
        let Some(id) = args
            .next()
            .and_then(|v| v.into_string().ok())
            .filter(|s| !s.trim().is_empty())
        else {
            return Some(Err("Missing workspace id".into()));
        };
        ((id != "default").then_some(id), args.next())
    } else if flag == OsStr::new("--index-interview") {
        // Old launchers can supply the permitted directory via the environment.
        (None, std::env::var_os("NEXQ_LIBRARY_ROOT"))
    } else {
        return None;
    };
    Some(
        root.map(|root| Batch {
            workspace,
            root: PathBuf::from(root),
            files: args.map(PathBuf::from).collect(),
        })
        .ok_or_else(|| "An explicit Library root is required".into()),
    )
}

fn checked_files(root: &Path, paths: &[PathBuf]) -> Result<Vec<PathBuf>, Error> {
    if !root.is_absolute() || !root.is_dir() || paths.is_empty() {
        return Err("Supply an absolute directory and at least one file".into());
    }
    let base = root.canonicalize()?;
    let mut names = HashSet::new();
    paths
        .iter()
        .map(|path| {
            if !path.is_absolute() {
                return Err("Expected absolute file paths".into());
            }
            let file = path.canonicalize()?;
            if !file.starts_with(&base) || !file.is_file() {
                return Err("File outside the selected Library root or not a file".into());
            }
            let name = file
                .file_name()
                .and_then(OsStr::to_str)
                .ok_or("Invalid file name")?;
            if !names.insert(name.to_lowercase()) {
                return Err("Duplicate file name in import batch".into());
            }
            Ok(file)
        })
        .collect()
}

fn identical(source: &Path, copy: &Path) -> std::io::Result<bool> {
    use std::io::Read;
    let mut left = std::fs::File::open(source)?;
    let mut right = std::fs::File::open(copy)?;
    if left.metadata()?.len() != right.metadata()?.len() {
        return Ok(false);
    }
    let (mut a, mut b) = ([0; 8192], [0; 8192]);
    loop {
        let n = left.read(&mut a)?;
        if n == 0 {
            return Ok(right.read(&mut b)? == 0);
        }
        right.read_exact(&mut b[..n])?;
        if a[..n] != b[..n] {
            return Ok(false);
        }
    }
}

pub(crate) async fn run(app: &tauri::AppHandle, batch: Result<Batch, Error>) -> Result<(), Error> {
    let batch = batch?;
    let files = checked_files(&batch.root, &batch.files)?;
    let ws = workspace_commands::list_workspaces(app.state())
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|w| {
            w.keep_separate
                && !w.include_general
                && batch
                    .workspace
                    .as_ref()
                    .map_or(w.is_default, |id| *id == w.id)
        })
        .ok_or("Choose an isolated workspace without General")?;
    let detail = workspace_commands::get_workspace(ws.id.clone(), app.state())
        .await
        .map_err(|e| e.to_string())?;
    let resources = {
        let state = app.state::<crate::AppState>();
        let library = state.context.as_ref().ok_or("Library is unavailable")?;
        let docs = crate::context::lock_library(library).list_resources();
        docs
    };
    // A Library document is a copy. Rebuilding an unrelated or stale copy
    // merely because it has the same display name would report false success.
    let mut plan = Vec::new();
    for file in files {
        let name = file
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or("Invalid file name")?
            .to_lowercase();
        let mut matches = resources.iter().filter(|doc| {
            doc.name.to_lowercase() == name
                && detail
                    .items
                    .iter()
                    .any(|item| item.kind == ItemKind::Document && item.ref_id == doc.id)
        });
        let existing = if let Some(doc) = matches.next() {
            if matches.next().is_some() || !identical(&file, Path::new(&doc.file_path))? {
                return Err("Conflicting Library document. Resolve it in Library first.".into());
            }
            Some(doc.id.clone())
        } else {
            None
        };
        plan.push((file, existing));
    }
    for (file, existing) in plan {
        let id = if let Some(id) = existing {
            id
        } else {
            let saved = context_commands::load_context_file(
                file.to_str().ok_or("Invalid path")?.to_owned(),
                Some(ws.id.clone()),
                app.state(),
                app.clone(),
            )
            .await
            .map_err(|e| e.to_string())?;
            serde_json::from_str::<serde_json::Value>(&saved)?["id"]
                .as_str()
                .ok_or("No document ID")?
                .to_owned()
        };
        rag_commands::rebuild_file_index(id, app.clone(), app.state())
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_checks_the_whole_batch_and_normalizes_before_containment() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let file = root.join("lib.rs");
        let outside = root.join("../Cargo.toml");
        assert!(checked_files(&root, &[]).is_err());
        assert!(checked_files(&root, &[PathBuf::from("lib.rs")]).is_err());
        assert!(checked_files(&root, &[file.clone(), outside]).is_err());
        assert!(checked_files(&root, &[file.clone(), file.clone()]).is_err());
        assert_eq!(
            checked_files(&root, &[file.clone()]).unwrap(),
            vec![file.canonicalize().unwrap()]
        );
        assert!(identical(&file, &file).unwrap());
        assert!(!identical(&file, &root.join("library_import.rs")).unwrap());
    }
}
