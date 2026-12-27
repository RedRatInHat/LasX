//! Filename search is an agent-initiated, read-only operation. Codex performs
//! the lookup locally. No command interpolation, document reads or persistent
//! index. The model supplies a leaf name, never filesystem roots.
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
};

pub(super) const ENABLED: bool = cfg!(windows);
const TOOL: &str = "find_local_paths";

pub(super) fn is_tool(params: &Value) -> bool {
    params["tool"] == TOOL && params["namespace"].is_null()
}

/// Each started tool item authorizes a single call in this turn. A request
/// for another thread/turn cannot consume a valid item's admission.
pub(super) fn take<'a>(
    pending: &mut HashMap<String, bool>,
    params: &'a Value,
    thread: &str,
    turn: &str,
) -> Option<(&'a str, &'a str)> {
    if !is_tool(params) || params["threadId"] != thread || params["turnId"] != turn {
        return None;
    }
    let call = params["callId"].as_str()?;
    if call.is_empty() || !std::mem::take(pending.get_mut(call)?) {
        return None;
    }
    let args = params["arguments"].as_object()?;
    let name = args.get("name")?.as_str()?.trim();
    if args.len() != 1 || !valid_name(name) {
        return None;
    }
    Some((call, name))
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', ':', '*', '?'])
        && !name.chars().any(char::is_control)
}

/// Spoken names and on-disk names may use different writing systems.
/// Keep the literal spelling first. Normalization cannot introduce a path
/// operator or turn an unrepresentable name into a wildcard.
fn spellings(name: &str) -> Vec<String> {
    let mut names = vec![name.to_owned()];
    if !name.is_ascii() {
        let latin = deunicode::deunicode(name);
        let latin = latin.trim();
        if latin != name && valid_name(latin) && latin.chars().any(|ch| ch.is_ascii_alphanumeric())
        {
            names.push(latin.to_owned());
        }
    }
    names
}

/// Search the working folder first. Only a session with NexQ's empty
/// default working folder can extend a miss to local fixed disks.
#[derive(Clone)]
pub(super) struct Scope {
    pub cwd: PathBuf,
    computer: bool,
}

pub(super) struct Query {
    pub roots: Vec<PathBuf>,
    pub name: String,
    spellings_left: u32,
}

impl Query {
    /// Reserve time for other spellings in this scope. A fast miss leaves
    /// its unused time available to the next lookup.
    pub fn budget(&self, remaining: std::time::Duration) -> std::time::Duration {
        remaining / self.spellings_left
    }
}

impl Scope {
    /// The advertised capability and the actual root selection must agree.
    /// No user paths, guessed names or task-specific directions in the schema.
    pub fn spec(&self) -> Value {
        let description = if self.computer {
            "Returns absolute paths of files or directories matching a literal or transliterated name on local fixed drives."
        } else {
            "Returns absolute paths of files or directories matching a literal or transliterated name under the selected working directory."
        };
        json!({
            "type":"function", "name":TOOL, "deferLoading":false,
            "description": description,
            "inputSchema":{
                "type":"object", "properties":{"name":{
                    "type":"string",
                    "description":"A literal file or directory name or substring, without wildcards or path separators."
                }},
                "additionalProperties":false, "required":["name"]
            }
        })
    }

    pub fn resolve(folder: Option<&Path>) -> Result<Self, String> {
        Ok(Self {
            cwd: super::super::live_agent::folder(folder)?,
            computer: folder.is_none(),
        })
    }

    pub fn queries(&self, name: &str) -> impl Iterator<Item = Query> + '_ {
        let names = spellings(name);
        let count = names.len();
        self.locations().flat_map(move |roots| {
            names
                .clone()
                .into_iter()
                .enumerate()
                .map(move |(i, name)| Query {
                    roots: roots.clone(),
                    name,
                    spellings_left: (count - i) as u32,
                })
        })
    }

    fn locations(&self) -> impl Iterator<Item = Vec<PathBuf>> + '_ {
        std::iter::once(vec![self.cwd.clone()])
            .chain(
                self.computer
                    .then_some(())
                    .into_iter()
                    .map(|_| local_roots()),
            )
            .filter(|roots| !roots.is_empty())
    }
}

fn local_roots() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        use windows::{
            core::HSTRING,
            Win32::{
                Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives},
                System::WindowsProgramming::DRIVE_FIXED,
            },
        };
        // SAFETY: GetLogicalDrives has no arguments. Each root passed to
        // GetDriveTypeW is a live, NUL-terminated absolute drive root.
        let mask = unsafe { GetLogicalDrives() };
        (b'A'..=b'Z')
            .filter(|c| mask & (1 << (c - b'A')) != 0)
            .map(|c| format!("{}:\\", char::from(c)))
            .filter(|s| unsafe { GetDriveTypeW(&HSTRING::from(s.as_str())) == DRIVE_FIXED })
            .map(PathBuf::from)
            .collect()
    }
    #[cfg(not(windows))]
    Vec::new()
}

/// The native search ranks fuzzy matches against entire paths. Only return
/// matching leaf names under the roots sent by this session.
fn matches(result: &Value, roots: &[PathBuf], name: &str) -> Option<Vec<PathBuf>> {
    let name = name.to_lowercase();
    let mut hits = Vec::new();
    for item in result.get("files")?.as_array()? {
        let root = Path::new(item.get("root")?.as_str()?);
        let path = Path::new(item.get("path")?.as_str()?);
        if !roots.iter().any(|r| r == root)
            || !path.components().all(|c| matches!(c, Component::Normal(_)))
            || !path.file_name()?.to_str()?.to_lowercase().contains(&name)
        {
            continue;
        }
        hits.push(root.join(path));
    }
    Some(hits)
}

/// A full leaf is conclusive. A stem or substring can still be displaced by a
/// later snapshot or another spelling. On ties keep the earlier spelling.
#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
enum Rank {
    #[default]
    Empty,
    Substring,
    Stem,
    Leaf,
}

#[derive(Default)]
pub(super) struct Hits {
    rank: Rank,
    pub paths: Vec<PathBuf>,
}

impl Hits {
    pub fn exact(&self) -> bool {
        self.rank == Rank::Leaf
    }

    pub fn prefer(&mut self, other: Self) {
        if other.rank > self.rank {
            *self = other;
        }
    }

    fn ranked(paths: Vec<PathBuf>, query: &str) -> Self {
        let query = query.to_lowercase();
        let mut hits = Self::default();
        for path in paths {
            let matches = |leaf: &std::ffi::OsStr| leaf.to_string_lossy().to_lowercase() == query;
            let rank = if path.file_name().is_some_and(matches) {
                Rank::Leaf
            } else if path.file_stem().is_some_and(matches) {
                Rank::Stem
            } else {
                Rank::Substring
            };
            if rank > hits.rank {
                hits.rank = rank;
                hits.paths.clear();
            }
            if rank == hits.rank {
                hits.paths.push(path);
            }
        }
        hits
    }
}

/// A sessionCompleted notification can precede its last sessionUpdated.
/// Wake the turn for verification, but keep accepting updates until stop.
pub(super) struct Stream {
    id: String,
    roots: Vec<PathBuf>,
    query: String,
    pub best: Hits,
    wake: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Stream {
    pub fn new(
        id: &str,
        roots: Vec<PathBuf>,
        name: &str,
    ) -> (Self, tokio::sync::oneshot::Receiver<()>) {
        let (wake, rx) = tokio::sync::oneshot::channel();
        (
            Self {
                id: id.into(),
                roots,
                query: name.into(),
                best: Hits::default(),
                wake: Some(wake),
            },
            rx,
        )
    }

    pub fn observe(&mut self, result: &Value) -> Option<()> {
        let paths = matches(result, &self.roots, &self.query)?;
        let hits = Hits::ranked(paths, &self.query);
        // Replace equally good snapshots instead of accumulating unbounded paths.
        if hits.rank >= self.best.rank {
            self.best = hits;
        }
        Some(())
    }

    pub fn receive(&mut self, params: &Value, completed: bool) {
        if params["sessionId"] != self.id {
            return;
        }
        if !completed {
            if params["query"] != self.query {
                return;
            }
            if self.observe(params).is_none() {
                self.wake.take();
                return;
            }
            if !self.best.exact() {
                return;
            }
        }
        if let Some(wake) = self.wake.take() {
            let _ = wake.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_and_transliteration_stay_in_the_same_scope_and_cannot_add_operators() {
        let cwd = std::env::current_dir().unwrap();
        let scope = Scope::resolve(Some(&cwd)).unwrap();
        assert_eq!(
            scope
                .queries("Сигнал")
                .map(|q| (q.roots, q.name))
                .collect::<Vec<_>>(),
            vec![
                (vec![cwd.clone()], "Сигнал".into()),
                (vec![cwd], "Signal".into())
            ]
        );
        assert_eq!(spellings("München"), ["München", "Munchen"]);
        assert_eq!(spellings("one"), ["one"]);
        assert_eq!(spellings("a／b"), ["a／b"]);
        assert_eq!(spellings("．．"), ["．．"]);
    }

    #[test]
    fn unused_time_is_not_lost_to_an_arbitrary_per_scan_deadline() {
        use std::time::Duration;
        let scope = Scope::resolve(Some(&std::env::current_dir().unwrap())).unwrap();
        let total = Duration::from_secs(15);
        assert_eq!(scope.queries("mixed").next().unwrap().budget(total), total);
        let mut queries = scope.queries("Équipe");
        assert_eq!(queries.next().unwrap().budget(total), total / 2);
        let left = total - Duration::from_millis(30);
        assert_eq!(queries.next().unwrap().budget(left), left);
    }

    #[test]
    fn exact_match_finishes_early_and_old_or_partial_results_cannot_win() {
        let root = PathBuf::from("root");
        let (mut stream, mut rx) = Stream::new("now", vec![root.clone()], "résumé");
        let update = |id: &str, query: &str, name: &str| {
            json!({
                "sessionId":id, "query":query,"files":[{"root":root,"path":name}]
            })
        };
        stream.receive(&update("old", "résumé", "résumé"), false);
        stream.receive(&update("now", "other", "résumé"), false);
        stream.receive(&update("now", "résumé", "résumé-old"), false);
        stream.receive(&json!({"sessionId":"old"}), true);
        assert!(matches!(
            rx.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        let mut ranked = update("now", "résumé", "résumé-old");
        ranked["files"]
            .as_array_mut()
            .unwrap()
            .push(json!({"root":root,"path":"src/RÉSUMÉ.rs"}));
        stream.receive(&ranked, false);
        assert!(rx.try_recv().is_err(), "a stem cannot terminate a scan");
        stream.receive(&update("now", "résumé", "docs/Résumé"), false);
        stream.receive(&json!({"sessionId":"now"}), true);
        rx.try_recv().unwrap();
        assert_eq!(stream.best.paths, vec![root.join("docs/Résumé")]);
    }

    #[test]
    fn cancellation_drops_results_and_completion_requests_verification() {
        let (prior, old_rx) = Stream::new("previous", vec![], "a");
        drop(prior);
        assert!(old_rx.blocking_recv().is_err());
        let (mut current, rx) = Stream::new("current", vec![], "a");
        current.receive(&json!({"sessionId":"current"}), true);
        rx.blocking_recv().unwrap();
        assert!(!current.best.exact());
    }

    #[test]
    fn a_late_exact_snapshot_beats_the_archive_in_either_event_order() {
        let root = PathBuf::from("root");
        for completed_first in [false, true] {
            let (mut scan, mut signal) = Stream::new("s", vec![root.clone()], "Engine");
            let update = |path: &str| json!({"sessionId":"s", "query":"Engine","files":[{"root":root,"path":path}]});
            scan.receive(&update("Engine.zip"), false);
            assert!(signal.try_recv().is_err());
            if completed_first { scan.receive(&json!({"sessionId":"s"}), true); }
            scan.receive(&update("src/Engine"), false);
            if !completed_first { scan.receive(&json!({"sessionId":"s"}), true); }
            scan.observe(&update("Engine.old")).unwrap();
            signal.try_recv().unwrap();
            assert_eq!(scan.best.paths, vec![root.join("src/Engine")]);
        }
    }

    #[test]
    fn only_a_matching_turn_can_consume_a_single_search() {
        let mut pending = HashMap::from([("one".to_string(), true)]);
        let call = json!({"tool":TOOL,"callId":"one","threadId":"a","turnId":"1","arguments":{"name":"Résumé"}});
        assert_eq!(take(&mut pending, &call, "b", "1"), None);
        assert_eq!(take(&mut pending, &call, "a", "2"), None);
        let mut foreign = call.clone();
        foreign["namespace"] = json!("plugin");
        assert_eq!(take(&mut pending, &foreign, "a", "1"), None);
        assert_eq!(take(&mut pending, &call, "a", "1"), Some(("one", "Résumé")));
        pending.entry("one".into()).or_insert(true);
        assert_eq!(take(&mut pending, &call, "a", "1"), None);
    }

    #[test]
    fn tool_input_cannot_choose_roots_or_enumerate_by_wildcard() {
        for args in [
            json!({"name":""}),
            json!({"name":"*"}),
            json!({"name":"../a"}),
            json!({"name":"a","roots":["/"]}),
            json!({"name":"x\\y"}),
        ] {
            let mut pending = HashMap::from([("id".to_string(), true)]);
            let call =
                json!({"tool":TOOL,"callId":"id","threadId":"t","turnId":"1","arguments":args});
            assert!(take(&mut pending, &call, "t", "1").is_none());
        }
    }

    #[test]
    fn local_results_are_scoped_and_filtered_before_becoming_model_input() {
        let default = Scope::resolve(None).unwrap();
        assert!(default.computer);
        let cwd = default.cwd.clone();
        let selected = Scope::resolve(Some(&cwd)).unwrap();
        assert_ne!(
            default.spec()["description"],
            selected.spec()["description"]
        );
        assert_eq!(
            default.spec()["inputSchema"],
            selected.spec()["inputSchema"]
        );
        assert_eq!(
            selected.locations().collect::<Vec<_>>(),
            vec![vec![cwd.clone()]]
        );
        let result = json!({"files":[
            {"root":cwd, "path":"team/ПРОЕКТ.cpp"},
            {"root":cwd, "path":"проект/other.cpp"},
            {"root":cwd, "path":"../проект.cpp"},
            {"root":cwd.join("foreign"), "path":"проект.cpp"}
        ]});
        assert_eq!(
            matches(&result, std::slice::from_ref(&cwd), "проект"),
            Some(vec![cwd.join("team/ПРОЕКТ.cpp")])
        );
        assert_eq!(matches(&json!({"error":true}), &[cwd], "x"), None);
    }
}
