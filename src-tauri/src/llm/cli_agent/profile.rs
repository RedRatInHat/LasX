//! Optional CLI homes. One immutable snapshot per app launch keeps cached
//! model lists, sign-in probes and long-running sessions on the same account.
//! Never change the parent environment or import an existing credential file.
use super::CliAgentKind;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Command,
    sync::OnceLock,
};

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Profile {
    pub directory: PathBuf,
    pub isolated: bool,
}

// Only an adapter may declare how its CLI selects a profile. No executable,
// path or environment variable name is taken from frontend input.
fn home_key(kind: CliAgentKind) -> Option<&'static str> {
    match kind {
        CliAgentKind::Codex => Some("CODEX_HOME"),
        _ => None,
    }
}

type Profiles = HashMap<CliAgentKind, Profile>;
static ACTIVE: OnceLock<Profiles> = OnceLock::new();

fn profiles(root: &Path, saved: &serde_json::Value) -> Profiles {
    CliAgentKind::ALL
        .into_iter()
        .filter_map(|kind| {
            home_key(kind)?;
            let id = kind.provider_id();
            let name = id.trim_end_matches("_cli");
            Some((
                kind,
                Profile {
                    directory: root.join(format!("{name}-nexq")),
                    isolated: saved[id]["isolated_profile"].as_bool() == Some(true),
                },
            ))
        })
        .collect()
}

pub fn init(root: &Path, saved: &serde_json::Value) {
    ACTIVE.get_or_init(|| profiles(root, saved));
}

pub fn current(kind: CliAgentKind) -> Option<Profile> {
    ACTIVE.get()?.get(&kind).cloned()
}

pub fn directory(kind: CliAgentKind) -> Option<PathBuf> {
    current(kind).filter(|p| p.isolated).map(|p| p.directory)
}

fn apply_home(cmd: &mut Command, key: &str, home: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(home)?;
    cmd.env(key, home);
    Ok(())
}

pub fn apply(kind: CliAgentKind, cmd: &mut Command) -> std::io::Result<()> {
    if let (Some(key), Some(home)) = (home_key(kind), directory(kind)) {
        apply_home(cmd, key, &home)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn profiles_are_opt_in_scoped_and_adapter_owned() {
        let root = crate::app_paths::data_dir();
        for invalid in [
            json!(null),
            json!({}),
            json!({"codex_cli":{"isolated_profile":"true"}}),
        ] {
            assert!(!profiles(&root, &invalid)[&CliAgentKind::Codex].isolated);
        }
        let selected = profiles(
            &root,
            &json!({
                "codex_cli": {"isolated_profile":true, "directory":"elsewhere"},
                "claude_cli": {"isolated_profile":true}
            }),
        );
        assert!(!selected.contains_key(&CliAgentKind::Claude));
        let p = &selected[&CliAgentKind::Codex];
        assert!(p.isolated);
        assert_eq!(p.directory, root.join("codex-nexq"));
        let before = std::env::var_os("CODEX_HOME");
        let mut child = Command::new("fixture");
        apply_home(&mut child, "CODEX_HOME", &p.directory).unwrap();
        assert_eq!(
            child.get_envs().next().unwrap().1,
            Some(p.directory.as_os_str())
        );
        assert_eq!(std::env::var_os("CODEX_HOME"), before);
        assert!(apply_home(&mut child, "CODEX_HOME", &std::env::current_exe().unwrap()).is_err());
    }

    #[tokio::test]
    #[ignore = "requires a signed-in dedicated CLI profile and a separate test process"]
    async fn live_isolated_subscription() {
        let root = PathBuf::from(std::env::var_os("NEXQ_TEST_PROFILE_ROOT").unwrap());
        init(&root, &json!({"codex_cli":{"isolated_profile":true}}));
        let (program, args) = super::super::codex::find_codex().unwrap();
        assert_eq!(
            super::super::codex::models::codex_home(),
            root.join("codex-nexq")
        );
        let (status, _) = super::super::status::cli_agent_status(CliAgentKind::Codex).await;
        assert!(status.profile.unwrap().isolated);
        assert!(matches!(
            super::super::codex::login_status(&program, &args).await,
            super::super::codex::CodexLogin::ChatGpt { .. }
        ));
        assert!(!super::super::codex::probe_models(&program, &args)
            .await
            .unwrap()
            .is_empty());
    }
}
