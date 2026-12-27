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

#[cfg(test)]
pub fn init(root: &Path, saved: &serde_json::Value) {
    ACTIVE.get_or_init(|| profiles(root, saved));
}

// The store exposes the active profile to all windows and to older builds.
// Only inactive slots are archived. A requested switch takes effect on the
// next process start, before any window can seed models or restore grants.
const PROFILE_FIELDS: &[&str] = &[
    "cliAgentConfigs",
    "cliAgentModels",
    "liveAgentPreferences",
    "cliFallbackPinned",
];

fn activate(
    settings: &mut serde_json::Value,
    kind: CliAgentKind,
    profile: &Profile,
) -> Result<(), &'static str> {
    let id = kind.provider_id();
    let slot = if profile.isolated {
        "isolated"
    } else {
        "default"
    };
    let previous = match settings["cliProfileSlots"][id]["active"].as_str() {
        // An upgrade adopts the already selected profile. New switches always
        // have an explicit owner, even when the requested profile is empty.
        None if settings["cliProfileSlots"][id].is_null() => slot,
        Some("default") => "default",
        Some("isolated") => "isolated",
        _ => return Err("Invalid CLI profile identity"),
    };
    if previous != slot {
        let mut restored = settings["cliProfileSlots"][id]
            .as_object_mut()
            .ok_or("Invalid CLI profile archive")?
            .remove(slot)
            .unwrap_or_else(|| serde_json::json!({}));
        if !restored.is_object() {
            return Err("Invalid CLI profile slot");
        }
        let mut parked = serde_json::json!({});
        for &field in PROFILE_FIELDS {
            let map = &mut settings[field];
            if map.is_null() {
                *map = serde_json::json!({});
            }
            let map = map.as_object_mut().ok_or("Invalid CLI profile settings")?;
            if let Some(value) = map.remove(id) {
                parked[field] = value;
            }
            if let Some(value) = restored.get_mut(field) {
                map.insert(id.to_owned(), value.take());
            }
        }
        settings["cliProfileSlots"][id][previous] = parked;
        let config = &mut settings["cliAgentConfigs"][id];
        if !(config.is_object() || config.is_null()) {
            return Err("Invalid CLI profile config");
        }
        config["isolated_profile"] = profile.isolated.into();
        let fast = config["fast_model"].as_str().unwrap_or_default().to_owned();
        if settings["llmProvider"] == id {
            settings["llmModel"] = fast.into();
        }
    }
    settings["cliProfileSlots"][id]["active"] = slot.into();
    Ok(())
}

/// The process owns profile selection. No window or late catalog refresh
/// can activate a different slot while an existing child is running.
pub fn startup<R: tauri::Runtime>(
    root: &Path,
    store: &tauri_plugin_store::Store<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut settings = serde_json::json!({});
    for &field in PROFILE_FIELDS
        .iter()
        .chain(&["cliProfileSlots", "llmProvider", "llmModel"])
    {
        if let Some(value) = store.get(field) {
            settings[field] = value;
        }
    }
    if !settings["cliProfileSlots"].is_null() && !settings["cliProfileSlots"].is_object() {
        return Err("Invalid CLI profile storage".into());
    }
    let active = profiles(root, &settings["cliAgentConfigs"]);
    for (&kind, profile) in &active {
        activate(&mut settings, kind, profile)?;
    }
    let mut changed = false;
    for (field, value) in settings.as_object().unwrap() {
        if store.get(field).as_ref() != Some(value) {
            store.set(field.clone(), value.clone());
            changed = true;
        }
    }
    if changed {
        store.save()?;
    }
    ACTIVE
        .set(active)
        .map_err(|_| "CLI profiles already initialized")?;
    Ok(())
}

pub(crate) fn protected_directories(root: &Path) -> impl Iterator<Item = PathBuf> {
    profiles(root, &serde_json::Value::Null)
        .into_values()
        .map(|p| p.directory)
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

    #[test]
    fn restart_projects_only_the_active_profiles_grants_catalog_and_config() {
        let kind = CliAgentKind::Codex;
        let id = kind.provider_id();
        let mut data = json!({
            "llmProvider": id, "llmModel": "main",
            "cliAgentConfigs": {"codex_cli":{"fast_model":"main"},"claude_cli":{"fast_model":"other"}},
            "liveAgentPreferences":{"codex_cli":{"mode":"autonomous","permission":"full","folder":"folder"}},
            "cliAgentModels":{"codex_cli":[{"value":"main"}]},
            "cliFallbackPinned":{"codex_cli":true}
        });
        let select = |data: &mut serde_json::Value, isolated| {
            data["cliAgentConfigs"][id]["isolated_profile"] = json!(isolated);
            let set = profiles(Path::new("profiles"), &data["cliAgentConfigs"]);
            activate(data, kind, &set[&kind]).unwrap();
        };
        select(&mut data, false);
        select(&mut data, true);
        assert!(data["cliAgentModels"][id].is_null());
        assert!(data["liveAgentPreferences"][id].is_null());
        assert!(data["cliFallbackPinned"][id].is_null());
        assert_eq!(data["llmModel"], "");
        assert_eq!(
            data["cliAgentConfigs"][id],
            json!({"isolated_profile":true})
        );
        data["cliAgentConfigs"][id]["fast_model"] = json!("private");
        data["cliAgentModels"][id] = json!([{"value":"private"}]);
        data["liveAgentPreferences"][id] =
            json!({"mode":"assistant","permission":"inherit","folder":null});
        select(&mut data, false);
        assert_eq!(data["liveAgentPreferences"][id]["permission"], "full");
        assert_eq!(data["liveAgentPreferences"][id]["folder"], "folder");
        assert_eq!(data["cliAgentModels"][id][0]["value"], "main");
        assert_eq!(data["llmModel"], "main");
        select(&mut data, true);
        select(&mut data, true);
        assert_eq!(data["llmModel"], "private");
        assert_eq!(data["cliAgentModels"][id][0]["value"], "private");
        assert_eq!(data["liveAgentPreferences"][id]["mode"], "assistant");
        assert_eq!(data["cliAgentConfigs"]["claude_cli"]["fast_model"], "other");
    }

    #[test]
    fn an_existing_isolated_installation_is_adopted_once_and_never_seeds_the_default_slot() {
        let kind = CliAgentKind::Codex;
        let mut settings = json!({
            "cliAgentConfigs":{"codex_cli":{"isolated_profile":true,"fast_model":"local"}},
            "liveAgentPreferences":{"codex_cli":{"mode":"assistant","permission":"inherit"}}
        });
        let mut p = profiles(Path::new("root"), &settings["cliAgentConfigs"])[&kind].clone();
        activate(&mut settings, kind, &p).unwrap();
        assert_eq!(
            settings["cliProfileSlots"]["codex_cli"]["active"],
            "isolated"
        );
        assert_eq!(
            settings["cliAgentConfigs"]["codex_cli"]["fast_model"],
            "local"
        );
        p.isolated = false;
        activate(&mut settings, kind, &p).unwrap();
        assert!(settings["liveAgentPreferences"]["codex_cli"].is_null());
        assert!(settings["cliAgentConfigs"]["codex_cli"]["fast_model"].is_null());
        p.isolated = true;
        activate(&mut settings, kind, &p).unwrap();
        assert_eq!(
            settings["cliAgentConfigs"]["codex_cli"]["fast_model"],
            "local"
        );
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
