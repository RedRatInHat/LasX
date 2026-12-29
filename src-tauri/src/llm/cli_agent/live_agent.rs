//! Computer access is an explicit capability of a CLI harness during a live meeting.
//! Interview is the absence of a request and never goes through this module.
use super::{
    manager::{SessionHandle, SessionScope, Tier},
    protocol::{ToolResult, ToolUse},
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

/// Shared with the overlay, including queued work and image previews. The
/// harness still validates the requested grant independently of model routing.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LiveActions {
    pub agent_actions: Vec<String>,
    pub answer_actions: Vec<String>,
    pub continuation_actions: Vec<String>,
    pub deep_actions: Vec<String>,
    deep_agents: Vec<Mode>,
}

pub(crate) static ACTIONS: std::sync::LazyLock<LiveActions> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../src/lib/liveActions.json")).expect("bundled live action policy")
});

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
    /// Authentication can succeed before the host is ready for local commands.
    pub sandbox_setup_required: bool,
}

impl Capabilities {
    pub(super) fn restrict_to(&mut self, other: &Self) {
        self.assistant.retain(|p| other.assistant.contains(p));
        self.autonomous.retain(|p| other.autonomous.contains(p));
        if self.inherited != other.inherited { self.inherited = None; }
        self.sandbox_setup_required |= other.sandbox_setup_required;
    }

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
    async fn capabilities(&self, cwd: &Path, fast: &str, deep: &str, assist: Option<&str>) -> Result<Capabilities, AgentError>;
    async fn open(
        &self,
        request: &Request,
        model: ResolvedModel,
        system_prompt: &str,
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
        None => {
            // The first agent request can precede the regular meeting session.
            let cwd = super::command::sandbox_dir();
            std::fs::create_dir_all(&cwd).map_err(|e| format!("Cannot prepare the agent working directory: {e}"))?;
            Ok(cwd)
        }
    }
}

impl Request {
    pub fn validate(&self, scope: &SessionScope, active: Option<CliAgentKind>, action: &str) -> Result<(), String> {
        if !matches!(scope, SessionScope::Live(id) if !id.is_empty() && id == &self.meeting_id)
            || !ACTIONS.agent_actions.iter().any(|allowed| allowed == action)
            || Some(self.provider) != active
            || harness(self.provider).is_none()
        {
            return Err("The meeting or agent changed. Select a supported agent again.".into());
        }
        Ok(())
    }

    pub fn tier(&self) -> Tier {
        if ACTIONS.deep_agents.contains(&self.mode) { Tier::Deep } else { Tier::Fast }
    }

    /// The scenario owns the role and answer style. It is not a grant, a
    /// restriction on tools, or a task to execute. The harness enforces access.
    pub(crate) fn system_prompt(&self, scenario: &str) -> String {
        let role = super::routing::live_role(scenario);
        format!(
            "You are assisting the user during a live meeting in LasX. Follow the selected meeting \
             profile for your role, background facts, language and response style.\n\n\
             ## Meeting profile\n{role}\n\n\
             ## Current operating mode\n\
             Only the current request defines the task. Access and tool use are governed by the \
             current mode and harness, even if the profile says otherwise. {}",
            self.instructions()
        )
    }

    pub fn instructions(&self) -> &'static str {
        match self.mode {
            Mode::Assistant => "For questions about this computer or a specific project, inspect it to verify the facts. General interview questions do not require local inspection. Read only. Never modify files or request elevated permissions. Cite relevant file paths and lines when possible.",
            Mode::Autonomous => "You can work on this computer. When the user requests a specific edit, inspect the actual files, make the edit, verify it and report the result. Do not edit for informational questions. Do not guess which project to change. If the task or target is ambiguous, ask for clarification.",
        }
    }
}

/// Match tool results to real command starts. Text from the model and unrelated
/// tools cannot claim a successful command. No paths or arguments are retained.
#[derive(Default)]
pub(crate) struct LocalCommands {
    pending: std::collections::HashSet<String>,
    pub started: usize,
    pub completed: usize,
}

impl LocalCommands {
    pub fn started(&mut self, tool: &ToolUse) {
        if matches!(tool.name.as_str(), "LocalCommand" | "LocalSearch") && !tool.id.is_empty() && self.pending.insert(tool.id.clone()) {
            self.started += 1;
        }
    }

    pub fn finished(&mut self, result: &ToolResult) {
        if self.pending.remove(&result.tool_use_id) && !result.is_error {
            self.completed += 1;
        }
    }

    pub fn summary(&self) -> crate::user_error::UserError {
        use crate::user_error::UserError;
        if self.started == 0 {
            UserError::new("sources.noLocalCommands")
        } else {
            UserError::new("sources.localCommands").with("completed", self.completed).with("started", self.started)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_activity_counts_only_matching_successful_commands_once() {
        let mut commands = LocalCommands::default();
        let tool = |name: &str, id: &str| ToolUse { id: id.into(), name: name.into(), input: serde_json::Value::Null };
        let result = |id: &str, is_error| ToolResult { tool_use_id: id.into(), is_error };
        commands.started(&tool("Read", "doc"));
        commands.finished(&result("doc", false));
        assert_eq!(commands.summary().code, "sources.noLocalCommands");
        commands.started(&tool("LocalCommand", "a"));
        commands.started(&tool("LocalCommand", "b"));
        commands.finished(&result("a", true));
        commands.finished(&result("b", false));
        commands.finished(&result("b", false));
        assert_eq!((commands.started, commands.completed), (2, 1));
        commands.started(&tool("LocalSearch", "search"));
        commands.finished(&result("search", false));
        commands.finished(&result("search", false));
        assert_eq!((commands.started, commands.completed), (3, 2));
        assert_eq!(commands.summary().code, "sources.localCommands");
    }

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
        assert!(folder(None).unwrap().is_dir());
    }
}
