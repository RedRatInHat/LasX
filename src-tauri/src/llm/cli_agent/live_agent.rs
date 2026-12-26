//! Computer access is an explicit capability of a CLI harness during a live meeting.
//! Interview is the absence of a request and never goes through this module.
use super::{
    manager::{SessionHandle, SessionScope, Tier},
    session::AgentError,
    settings::ResolvedModel,
    CliAgentKind,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Assistant,
    Autonomous,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Permission {
    Inherit,
    Ask,
    Review,
    Full,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub meeting_id: String,
    pub provider: CliAgentKind,
    pub mode: Mode,
    pub permission: Permission,
    pub folder: Option<PathBuf>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub assistant: Vec<Permission>,
    pub autonomous: Vec<Permission>,
    /// A missing value means the harness resolves its own default at thread start.
    pub inherited: Option<Permission>,
}

impl Capabilities {
    pub fn allows(&self, mode: Mode, permission: Permission) -> bool {
        match mode {
            Mode::Assistant => &self.assistant,
            Mode::Autonomous => &self.autonomous,
        }
        .contains(&permission)
    }
}

pub type Respond = Box<dyn FnOnce(bool) + Send>;
pub type Ask = Arc<dyn Fn(String, Respond) + Send + Sync>;

/// Providers implement both halves. A provider id alone never grants access.
/// Start a fresh session for each task. A write turn must never be replayed as
/// context or retried on an outage, or survive a permission change.
#[async_trait]
pub trait Harness: Sync {
    async fn capabilities(&self, cwd: &Path, fast: &str, deep: &str) -> Result<Capabilities, AgentError>;
    async fn open(
        &self,
        cwd: PathBuf,
        model: ResolvedModel,
        mode: Mode,
        permission: Permission,
        ask: Ask,
    ) -> Result<Box<dyn SessionHandle>, AgentError>;
}

pub fn harness(kind: CliAgentKind) -> Option<&'static dyn Harness> {
    match kind {
        CliAgentKind::Codex => Some(&super::codex::access::CodexHarness),
        CliAgentKind::Claude | CliAgentKind::Antigravity | CliAgentKind::OpenCode => None,
    }
}

pub fn folder(requested: Option<&Path>) -> Result<PathBuf, String> {
    match requested {
        Some(p) if p.is_absolute() && p.is_dir() => Ok(p.to_owned()),
        Some(_) => Err("Select an existing absolute project folder.".into()),
        None => Ok(super::command::sandbox_dir()),
    }
}

impl Request {
    pub fn validate(&self, scope: &SessionScope, active: Option<CliAgentKind>, action: &str) -> Result<(), String> {
        if !matches!(scope, SessionScope::Live(id) if !id.is_empty() && id == &self.meeting_id)
            || !matches!(action, "Assist" | "AskQuestion")
            || Some(self.provider) != active
            || harness(self.provider).is_none()
        {
            return Err("The meeting or agent changed. Select a supported agent again.".into());
        }
        Ok(())
    }

    pub fn tier(&self) -> Tier {
        match self.mode {
            Mode::Assistant => Tier::Fast,
            Mode::Autonomous => Tier::Deep,
        }
    }

    pub fn instructions(&self) -> &'static str {
        match self.mode {
            Mode::Assistant => "Inspect the computer and project to answer the user's question accurately. Read only. Never modify files or request elevated permissions. Cite relevant file paths and lines when possible.",
            Mode::Autonomous => "You can work on this computer. When the user requests a specific edit, inspect the actual files, make the edit, verify it and report the result. Do not edit for informational questions. Do not guess which project to change. If the task or target is ambiguous, ask for clarification.",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_actions_in_the_same_live_meeting_and_harness_can_run() {
        let mut req = Request {
            meeting_id: "live".into(),
            provider: CliAgentKind::Codex,
            mode: Mode::Autonomous,
            permission: Permission::Inherit,
            folder: None,
        };
        let live = SessionScope::Live("live".into());
        let active = Some(CliAgentKind::Codex);
        assert!(req.validate(&live, active, "AskQuestion").is_ok());
        assert!(req.validate(&live, active, "Assist").is_ok());
        assert!(req.validate(&live, None, "Assist").is_err());
        assert!(req.validate(&live, active, "MeetingSummary").is_err());
        assert!(req
            .validate(&SessionScope::Past("live".into()), active, "Assist")
            .is_err());
        assert!(req
            .validate(&SessionScope::Live("new".into()), active, "Assist")
            .is_err());
        req.provider = CliAgentKind::Claude;
        assert!(req.validate(&live, active, "Assist").is_err());
        assert!(req.validate(&live, Some(req.provider), "Assist").is_err());
        assert!(folder(Some(Path::new("."))).is_err());
    }
}
