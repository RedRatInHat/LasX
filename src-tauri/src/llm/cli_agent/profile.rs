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
    // Never accept a directory from the UI or serialize the user's default home.
    #[serde(skip)]
    default_home: PathBuf,
}

// Only an adapter may declare how its CLI selects a profile. No executable,
// path or environment variable name is taken from frontend input.
struct Home {
    env: &'static str,
    default_folder: &'static str,
}

fn home_spec(kind: CliAgentKind) -> Option<Home> {
    match kind {
        CliAgentKind::Codex => Some(Home {
            env: "CODEX_HOME",
            default_folder: ".codex",
        }),
        _ => None,
    }
}

impl Home {
    fn resolve(&self) -> PathBuf {
        let path = std::env::var_os(self.env)
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let user = std::env::var_os("USERPROFILE")
                    .or_else(|| std::env::var_os("HOME"))
                    .unwrap_or_default();
                PathBuf::from(user).join(self.default_folder)
            });
        // Child processes may run in a different working directory.
        std::path::absolute(&path).unwrap_or(path)
    }
}

impl Profile {
    fn home(&self) -> &Path {
        if self.isolated {
            &self.directory
        } else {
            &self.default_home
        }
    }

    fn slot(&self) -> &'static str {
        if self.isolated {
            "isolated"
        } else {
            "default"
        }
    }

    fn identity(&self) -> String {
        use sha2::{Digest, Sha256};
        let path = crate::app_paths::resolved_path(self.home());
        let digest = Sha256::digest(path.as_os_str().as_encoded_bytes());
        // The adapter is the outer namespace. A slot alone cannot identify
        // user-selected homes, including a different CODEX_HOME on restart.
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        format!("{}-{hex}", self.slot())
    }
}

type Profiles = HashMap<CliAgentKind, Profile>;
static ACTIVE: OnceLock<Profiles> = OnceLock::new();

fn profiles(root: &Path, saved: &serde_json::Value) -> Profiles {
    CliAgentKind::ALL
        .into_iter()
        .filter_map(|kind| {
            let spec = home_spec(kind)?;
            let id = kind.provider_id();
            let name = id.trim_end_matches("_cli");
            Some((
                kind,
                Profile {
                    directory: root.join(format!("{name}-nexq")),
                    default_home: spec.resolve(),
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
    let slot = profile.slot();
    let owner = profile.identity();
    let archive = &mut settings["cliProfileSlots"][id];
    if archive.is_null() {
        *archive = serde_json::json!({});
    }
    let archive = archive
        .as_object_mut()
        .ok_or("Invalid CLI profile archive")?;
    let previous = match (archive.get("active"), archive.get("owner")) {
        (None, None) => "unassigned".to_owned(),
        (Some(active), Some(saved)) if matches!(active.as_str(), Some("isolated" | "default")) => {
            let key = saved.as_str().ok_or("Invalid CLI profile identity")?;
            if key.starts_with(&format!("{}-", active.as_str().unwrap())) {
                key.to_owned()
            } else {
                // A downgrade changed the active slot outside this version.
                "unassigned".to_owned()
            }
        }
        // Only a labelled built-in home has a known owner on upgrade.
        // An older default slot cannot attest to its effective directory.
        (Some(active), None) if active == "isolated" => Profile {
            isolated: true,
            ..profile.clone()
        }
        .identity(),
        (Some(active), None) if active == "default" => {
            if let Some(saved) = archive.remove("isolated") {
                archive.insert(
                    Profile {
                        isolated: true,
                        ..profile.clone()
                    }
                    .identity(),
                    saved,
                );
            }
            "unassigned".to_owned()
        }
        _ => return Err("Invalid CLI profile identity"),
    };
    if previous != owner {
        let mut restored = archive
            .remove(&owner)
            .unwrap_or_else(|| serde_json::json!({}));
        if !restored.is_object() {
            return Err("Invalid CLI profile slot");
        }
        let mut parked = serde_json::json!({});
        let had_config = !settings["cliAgentConfigs"][id].is_null();
        for &field in PROFILE_FIELDS {
            // An absent map allows the frontend to migrate other adapters'
            // legacy settings. Project only data owned by this adapter.
            if settings[field].is_null() && restored.get(field).is_none() {
                continue;
            }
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
        if !parked.as_object().unwrap().is_empty() {
            settings["cliProfileSlots"][id][previous] = parked;
        }
        if profile.isolated || had_config || !settings["cliAgentConfigs"][id].is_null() {
            let config = &mut settings["cliAgentConfigs"][id];
            if !(config.is_object() || config.is_null()) {
                return Err("Invalid CLI profile config");
            }
            config["isolated_profile"] = profile.isolated.into();
        }
        if settings["llmProvider"] == id {
            let model = settings["cliAgentConfigs"][id]["fast_model"]
                .as_str()
                .unwrap_or_default();
            settings["llmModel"] = model.to_owned().into();
        }
    }
    settings["cliProfileSlots"][id]["active"] = slot.into();
    settings["cliProfileSlots"][id]["owner"] = owner.into();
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
    ACTIVE
        .get()
        .cloned()
        .unwrap_or_else(|| profiles(root, &serde_json::Value::Null))
        .into_values()
        .flat_map(|p| [p.directory, p.default_home])
}

pub fn current(kind: CliAgentKind) -> Option<Profile> {
    ACTIVE.get()?.get(&kind).cloned()
}

pub fn directory(kind: CliAgentKind) -> Option<PathBuf> {
    current(kind)
        .map(|p| p.home().to_owned())
        .or_else(|| home_spec(kind).map(|spec| spec.resolve()))
}

fn apply_home(cmd: &mut Command, key: &str, home: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(home)?;
    cmd.env(key, home);
    #[cfg(windows)]
    if let Some(path) = super::shell_path::isolated_path() {
        cmd.env("PATH", path);
    }
    Ok(())
}

pub fn apply(kind: CliAgentKind, cmd: &mut Command) -> std::io::Result<()> {
    if let (Some(spec), Some(profile)) = (home_spec(kind), current(kind)) {
        if profile.isolated {
            apply_home(cmd, spec.env, profile.home())?;
        } else {
            cmd.env(spec.env, profile.home());
        }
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
        assert!(child.get_envs().any(|(key, value)| {
            key == "CODEX_HOME" && value == Some(p.directory.as_os_str())
        }));
        assert_eq!(std::env::var_os("CODEX_HOME"), before);
        assert!(apply_home(&mut child, "CODEX_HOME", &std::env::current_exe().unwrap()).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn isolated_children_use_the_windows_user_path_without_mutating_the_launcher() {
        let root = crate::app_paths::data_dir();
        let launcher = std::env::var_os("PATH");
        let private_bin = root.join("private-tools");
        let home = root.join("isolated-child");
        let mut child = Command::new("fixture");
        child.env("PATH", &private_bin);
        apply_home(&mut child, "CODEX_HOME", &home).unwrap();
        let path = child.get_envs().find(|(k, _)| *k == "PATH").unwrap().1.unwrap();
        let dirs: Vec<_> = std::env::split_paths(path).collect();
        assert!(!dirs.is_empty() && dirs.iter().all(|p| p.is_absolute()));
        assert!(!dirs.contains(&private_bin));
        assert!(dirs.iter().any(|p| p.join("cmd.exe").is_file()));
        assert_eq!(std::env::var_os("PATH"), launcher);
    }

    #[test]
    fn restart_projects_only_the_active_profiles_grants_catalog_and_config() {
        let kind = CliAgentKind::Codex;
        let id = kind.provider_id();
        let default = profiles(Path::new("profiles"), &json!({}))[&kind].identity();
        let mut data = json!({
            "cliProfileSlots":{"codex_cli":{"active":"default","owner":default}},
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
            "cliProfileSlots":{"codex_cli":{"active":"isolated"}},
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

    #[test]
    fn unused_adapter_does_not_shadow_legacy_settings_for_a_different_cli() {
        let kind = CliAgentKind::Codex;
        let mut data = json!({"claudeCliConfig":{"fast_model":"other"},"llmProvider":"claude_cli"});
        let set = profiles(Path::new("root"), &data["cliAgentConfigs"]);
        for _ in 0..2 {
            activate(&mut data, kind, &set[&kind]).unwrap();
            assert_eq!(data["claudeCliConfig"]["fast_model"], "other");
            for field in PROFILE_FIELDS {
                assert!(data.get(field).is_none(), "unexpected new key: {field}");
            }
        }
    }

    #[test]
    fn unowned_settings_cannot_authorize_a_new_profile_on_upgrade() {
        let kind = CliAgentKind::Codex;
        for slots in [json!(null), json!({"active":"default"})] {
            for isolated in [true, false] {
                let mut settings = json!({
                    "cliProfileSlots":{"codex_cli": slots},
                    "cliAgentConfigs":{"codex_cli":{"isolated_profile":isolated,"fast_model":"old"}},
                    "liveAgentPreferences":{"codex_cli":{"mode":"autonomous","permission":"full","folder":"old"}},
                    "cliAgentModels":{"codex_cli":[{"value":"old"}]}
                });
                let set = profiles(Path::new("root"), &settings["cliAgentConfigs"]);
                activate(&mut settings, kind, &set[&kind]).unwrap();
                assert!(settings["liveAgentPreferences"]["codex_cli"].is_null());
                assert!(settings["cliAgentModels"]["codex_cli"].is_null());
                assert!(settings["cliAgentConfigs"]["codex_cli"]["fast_model"].is_null());
                assert_eq!(
                    settings["cliProfileSlots"]["codex_cli"]["unassigned"]["liveAgentPreferences"]
                        ["permission"],
                    "full"
                );
                assert_eq!(
                    settings["cliAgentConfigs"]["codex_cli"]["isolated_profile"],
                    isolated
                );
            }
        }
    }

    #[test]
    fn settings_follow_the_actual_home_through_arbitrary_restarts() {
        let kind = CliAgentKind::Codex;
        let id = kind.provider_id();
        let mut settings = json!({"llmProvider":id});
        let mut written = HashMap::new();
        let mut seed = 24601u32;
        for step in 1..=500 {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let n = (seed >> 12) % 5;
            let profile = Profile {
                directory: PathBuf::from("app/codex-nexq"),
                isolated: n == 0,
                default_home: PathBuf::from(format!("profiles/{n}")),
            };
            activate(&mut settings, kind, &profile).unwrap();
            let expected = written.get(&n).cloned().unwrap_or(serde_json::Value::Null);
            assert_eq!(settings["liveAgentPreferences"][id]["folder"], expected);
            assert_eq!(settings["cliAgentModels"][id][0]["value"], expected);
            assert_eq!(settings["cliAgentConfigs"][id]["fast_model"], expected);
            if seed & 1 != 0 {
                let tag = json!(format!("owner-{n}-{step}"));
                settings["liveAgentPreferences"][id] =
                    json!({"mode":"autonomous","permission":"full","folder":tag});
                settings["cliAgentModels"][id] = json!([{"value":tag}]);
                settings["cliAgentConfigs"][id]["fast_model"] = tag.clone();
                written.insert(n, tag);
            }
        }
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
