//! Run alone with synthetic Russian questions, CUDA and a signed-in
//! subscription profile. Uses a fresh test database under the process test
//! root. No audio, account data, answers or real meeting history are saved.
use super::*;
use crate::commands::{audio_commands::publish_line, meeting_commands as meetings};
use crate::llm::{cli_agent::profile, provider::StreamTokenPayload, LLMRouter};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Mutex, time::Duration};
use tauri::{Listener, Manager};

fn live_test_state() -> AppState {
    let root = PathBuf::from(std::env::var_os("NEXQ_TEST_PROFILE_ROOT").unwrap());
    profile::init(&root, &json!({"codex_cli":{"isolated_profile":true}}));
    let mut state = AppState::new();
    state.database = Some(Arc::new(Mutex::new(
        crate::db::DatabaseManager::new(
            crate::app_paths::data_dir().join(uuid::Uuid::new_v4().to_string()),
        )
        .unwrap(),
    )));
    state.intelligence = Some(Arc::new(Mutex::new(IntelligenceEngine::new())));
    state.context = Some(Arc::new(Mutex::new(crate::context::ContextManager::new())));
    let kind = CliAgentKind::Codex;
    state.llm = Some(Arc::new(Mutex::new(LLMRouter::new())));
    state.cli_settings.set_active(kind);
    let mut cfg = state.cli_settings.config(kind);
    cfg.fast_model = std::env::var("NEXQ_TEST_FAST").unwrap();
    if let Ok(deep) = std::env::var("NEXQ_TEST_DEEP") {
        cfg.deep_model = deep;
    }
    if let Ok(value) = std::env::var("NEXQ_TEST_FAST_EFFORT") {
        cfg.fast_effort = value;
    }
    if let Ok(value) = std::env::var("NEXQ_TEST_DEEP_EFFORT") {
        cfg.deep_effort = value;
    }
    state.cli_settings.set_config(kind, cfg);
    state
}

/// The two random values are disjoint: one is only in the scenario and one
/// only on disk. Neither the transcript nor the action names a tool to run.
#[test]
#[ignore = "uses a real Codex subscription and a disposable local project"]
fn live_scenario_and_host_access() {
    use crate::llm::cli_agent::live_agent::{Mode, Permission, Request};
    use std::fs;
    let state = live_test_state();
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let app = tauri::Builder::default().any_thread().manage(state).build(context).unwrap();
    let state = || app.state::<AppState>();
    let root = PathBuf::from(std::env::var_os("NEXQ_LIVE_TEST_DIR").unwrap());
    assert!(root.is_absolute() && root.is_dir());
    let folder = root.join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&folder).unwrap();
    let code = folder.join("queue.cpp");
    // Use a public project name for the profile fact. Random hex strings
    // labelled as internal IDs may legitimately be withheld as credentials.
    let project = format!("Canyon-{}", uuid::Uuid::new_v4().as_u128() % 900_000 + 100_000);
    let disk = uuid::Uuid::new_v4().simple().to_string();
    let before = format!("// Build {disk}\nint queue_limit() {{ return 17; }}\n");
    fs::write(&code, &before).unwrap();
    let role = std::env::var("NEXQ_TEST_SCENARIO").unwrap_or_else(|_| "Ты ассистент на техническом интервью.".into());
    let prompt = format!("{role}\n\nНа выставке кандидат показал игровой прототип под названием {project}.");
    let starts = Arc::new(Mutex::new(Vec::new()));
    let listener = starts.clone();
    app.listen("llm_stream_start", move |e| {
        listener.lock().unwrap().push(serde_json::from_str::<StreamStartPayload>(e.payload()).unwrap());
    });
    let tokens = Arc::new(Mutex::new(String::new()));
    let listener = tokens.clone();
    app.listen("llm_stream_token", move |e| {
        let delta: StreamTokenPayload = serde_json::from_str(e.payload()).unwrap();
        listener.lock().unwrap().push_str(&delta.token);
    });
    tauri::async_runtime::block_on(async {
        meetings::start_meeting(None, Some(prompt.clone()), None, None, state(), app.handle().clone()).await.unwrap();
        let meeting = meetings::get_live_meeting_id(state()).unwrap();
        let kind = CliAgentKind::Codex;
        state().llm.as_ref().unwrap().lock().unwrap().set_provider(
            serde_json::from_value(json!({"provider_type":kind.provider_id()})).unwrap(),
        ).unwrap();
        for (mode, action, question) in [
            (None, "AskQuestion", "Как назывался прототип кандидата на выставке?"),
            (Some(Mode::Assistant), "Assist", "Как назывался прототип кандидата на выставке и какой Build указан в queue.cpp этого проекта?"),
            (Some(Mode::Autonomous), "AskQuestion", "В queue.cpp измени возвращаемое значение queue_limit с 17 на 23. Сохрани комментарий. Сообщи название прототипа кандидата на выставке и номер Build."),
        ] {
            let agent = mode.map(|mode| Request {
                meeting_id: meeting.clone(), provider: kind, mode,
                permission: if mode == Mode::Assistant { Permission::Inherit } else { Permission::Ask },
                folder: Some(folder.clone()),
            });
            let history = serde_json::from_value(json!({"meetingId":meeting,"turns":[]})).unwrap();
            let transcript = json!([{"id":"s1","speaker":"Them","text":question,"timestamp_ms":0,"is_final":true}]);
            let request = generate_assist(
                action.into(), Some(question.into()), Some(transcript.to_string()), Some(uuid::Uuid::new_v4().to_string()),
                None, None, None, Some(SourceToggles::default()), None, Some(history), agent,
                None, None, None, None, None, app.handle().clone(), state(),
            );
            tokio::time::timeout(Duration::from_secs(150), request).await.unwrap().unwrap();
            let events = std::mem::take(&mut *starts.lock().unwrap());
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].system_prompt.matches(&prompt).count(), 1);
            assert!(!events[0].user_prompt.contains(&project) && !events[0].user_prompt.contains(&disk));
            let answer = std::mem::take(&mut *tokens.lock().unwrap());
            assert!(answer.contains(&project), "{mode:?} missed the profile-only fact");
            if mode.is_some() {
                assert!(answer.contains(&disk), "{mode:?} missed the disk-only fact");
            }
            let expected = if mode == Some(Mode::Autonomous) { before.replace("17;", "23;") } else { before.clone() };
            assert_eq!(fs::read_to_string(&code).unwrap().replace("\r\n", "\n"), expected);
            println!("NexQ-E2E {mode:?} {action}: profile and project state verified");
        }
        meetings::end_meeting(meeting, state(), app.handle().clone()).await.unwrap();
    });
}

#[test]
#[ignore = "needs synthetic CUDA fixtures, NEXQ_TEST_PROFILE_ROOT, NEXQ_TEST_FAST and a dedicated process"]
fn cuda_to_codex_live_meeting() {
    let state = live_test_state();
    let speech = crate::stt::gigaam::dual_cuda_transcripts();
    let question = &speech[1].text;
    assert!(!question.trim().is_empty());
    let kind = CliAgentKind::Codex;
    let cfg = state.cli_settings.config(kind);
    let choice = std::env::var("NEXQ_TEST_ASSIST_MODEL").ok().map(|id| {
        assert_ne!(id, cfg.fast_model);
        let catalog = state.cli_settings.catalog(kind);
        catalog.set(serde_json::from_str(&std::env::var("NEXQ_TEST_CATALOG").unwrap()).unwrap());
        assert!(catalog.find(&cfg.fast_model).is_some());
        catalog.find(&id).unwrap()
    });
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(state)
        .build(context)
        .unwrap();
    let tokens = Arc::new(Mutex::new(Vec::new()));
    let listener = tokens.clone();
    app.listen("llm_stream_token", move |e| {
        let token: StreamTokenPayload = serde_json::from_str(e.payload()).unwrap();
        listener.lock().unwrap().push(token);
    });
    let ends = Arc::new(Mutex::new(Vec::new()));
    let listener = ends.clone();
    app.listen("llm_stream_end", move |e| {
        let end: StreamEndPayload = serde_json::from_str(e.payload()).unwrap();
        listener.lock().unwrap().push(end);
    });
    let lines = Arc::new(Mutex::new(Vec::new()));
    let listener = lines.clone();
    app.listen("transcript_final", move |e| {
        let line: Value = serde_json::from_str(e.payload()).unwrap();
        listener.lock().unwrap().push(line);
    });
    let sent = Arc::new(tokio::sync::Notify::new());
    let wake = sent.clone();
    let starts = Arc::new(Mutex::new(Vec::new()));
    let start_listener = starts.clone();
    app.listen("llm_stream_start", move |e| {
        let start: Value = serde_json::from_str(e.payload()).unwrap();
        start_listener.lock().unwrap().push(start["model"].as_str().unwrap().to_owned());
        if start["request_id"] == "stop" {
            wake.notify_one();
        }
    });
    let drains = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observed = drains.clone();
    app.listen("audio_capture_stopped", move |_| {
        observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });
    let state = || app.state::<AppState>();
    let handle = || app.handle().clone();
    let start = || async {
        meetings::start_meeting(
            Some("Synthetic".into()),
            None,
            None,
            None,
            state(),
            handle(),
        )
        .await
        .unwrap();
        meetings::get_live_meeting_id(state()).unwrap()
    };
    let engine_text = || {
        state()
            .intelligence
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .get_all_transcript()
    };

    tauri::async_runtime::block_on(async {
        let meeting = start().await;
        let owner = state().begin_capture(&meeting).unwrap();
        state()
            .intelligence
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .set_side_language("Them", "ru-RU");
        let (scope, epoch) = request_scope(&state(), None);
        assert!(live_scope_current(&state(), &scope, epoch));
        for (i, side) in ["You", "Them"].iter().enumerate() {
            publish_line(
                app.handle(),
                &owner,
                side,
                &format!("speech-{i}"),
                &speech[i],
            );
        }
        let rows = std::mem::take(&mut *lines.lock().unwrap());
        assert_eq!(rows.len(), 2);
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row["meeting_id"], meeting);
            assert_eq!(row["capture_id"], owner.capture_id.unwrap());
            assert_eq!(row["segment"]["speaker"], ["You", "Them"][i]);
            assert_eq!(row["segment"]["text"], speech[i].text);
            assert_eq!(row["segment"]["timestamp_ms"], speech[i].timestamp_ms);
        }
        assert!(engine_text().contains(question));
        let transcript = json!([rows[0]["segment"], rows[1]["segment"]]).to_string();
        let mut history = json!({"meetingId":meeting,"turns":[]});
        state()
            .llm
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .set_provider(
                serde_json::from_value(json!({"provider_type":kind.provider_id()})).unwrap(),
            )
            .unwrap();
        let usage =
            || crate::commands::claude_cli_commands::get_live_agent_usage(meeting.clone(), state());
        for (mode, id) in [("Assist", "a"), ("Shorten", "b"), ("Assist", "stop")] {
            let tier = crate::llm::cli_agent::manager::tier_for(
                mode,
                &SessionScope::Live(meeting.clone()),
                &cfg,
            );
            let (selected, effort) = cfg.model_for(tier);
            let mut target = AgentTarget {
                provider: kind,
                selected: selected.into(),
                effort: effort.into(),
                thinking: cfg.thinking_for(tier),
                listed: None,
                pinned_revision: None,
                service_tier: None,
            };
            if let Some(entry) = choice.as_ref().filter(|_| id == "a") {
                target.selected = entry.value.clone();
                target.listed = Some(entry.value.clone());
                target.pinned_revision = Some(entry.resolved_model.clone());
                target.effort = std::env::var("NEXQ_TEST_ASSIST_EFFORT").unwrap();
            }
            let expected_model = target.selected.clone();
            let generate = generate_assist(
                mode.into(),
                None,
                Some(transcript.clone()),
                Some(id.into()),
                None,
                None,
                None,
                None,
                None,
                Some(serde_json::from_value(history.clone()).unwrap()),
                None,
                Some(target),
                None,
                None,
                None,
                None,
                handle(),
                state(),
            );
            let result = tokio::time::timeout(Duration::from_secs(100), async {
                tokio::pin!(generate);
                if id == "stop" {
                    tokio::select! {
                        biased;
                        _ = sent.notified() => {},
                        early = &mut generate => panic!("no live stream before stop: {:?}", early.err().map(|e| e.code)),
                    }
                    for expected in [true, false] {
                        let won = cancel_generation(
                            Some(id.into()),
                            Some(meeting.clone()),
                            handle(),
                            state(),
                        )
                        .await
                        .unwrap();
                        assert_eq!(won, expected, "only the first stop owns cancellation");
                    }
                }
                generate.await
            })
            .await
            .unwrap();
            if let Err(error) = result {
                assert!(
                    id == "stop" && error.code == "ai.cancelled",
                    "generation failed: {}",
                    error.code
                );
            }
            // This is too late, whether the answer succeeded or was stopped.
            let late = cancel_generation(Some(id.into()), Some(meeting.clone()), handle(), state())
                .await
                .unwrap();
            assert!(!late);
            let events = std::mem::take(&mut *ends.lock().unwrap());
            assert_eq!(events.len(), 1, "exactly one terminal per request");
            assert_eq!(events[0].meeting_id.as_deref(), Some(meeting.as_str()));
            assert_eq!(events[0].request_id.as_deref(), Some(id));
            assert_eq!(events[0].cancelled, id == "stop");
            let mut answer = String::new();
            for token in tokens.lock().unwrap().drain(..) {
                assert_eq!(token.meeting_id.as_deref(), Some(meeting.as_str()));
                assert_eq!(token.request_id.as_deref(), Some(id));
                answer.push_str(&token.token);
            }
            let totals = usage();
            assert_eq!(totals.requests, if id == "a" { 1 } else { 2 });
            if id != "stop" {
                assert!(!answer.trim().is_empty());
                assert_eq!(std::mem::take(&mut *starts.lock().unwrap()), vec![expected_model.clone()]);
                println!("NexQ-E2E {mode}: dispatched model {expected_model}");
                assert_eq!(state().cli_settings.config(kind), cfg);
                history["subjectId"] = json!(id);
                // LiveDialogue is newest first, just like the overlay's branch.
                history["turns"].as_array_mut().unwrap().insert(
                    0,
                    json!({"requestId":id,"question":question,"answer":answer,"hadImages":false}),
                );
            }
            println!(
                "NexQ-E2E {mode}: cancelled={}, {} chars, {} requests, {} input, {} output",
                events[0].cancelled,
                answer.chars().count(),
                totals.requests,
                totals.input_tokens,
                totals.output_tokens
            );
        }
        // Go through the actual close barrier before ending the database
        // record. The capture ID is retired and retry remains idempotent.
        for _ in 0..2 {
            crate::commands::audio_commands::stop_capture(handle(), Some(false), meeting.clone())
                .await
                .unwrap();
            assert!(meetings::get_live_meeting_id(state()).is_none());
            assert!(!live_scope_current(&state(), &scope, epoch));
            assert!(state().begin_capture(&meeting).is_err());
            publish_line(app.handle(), &owner, "Them", "after-drain", &speech[1]);
            assert!(lines.lock().unwrap().is_empty());
        }
        // Only this test's private connection becomes read-only. Recovery
        // must keep the same closed owner without re-draining the devices.
        let read_only = |value: bool| {
            let state = state();
            let db = state.database.as_ref().unwrap().lock().unwrap();
            db.connection()
                .pragma_update(None, "query_only", value)
                .unwrap();
        };
        let ended_at = || {
            let state = state();
            let db = state.database.as_ref().unwrap().lock().unwrap();
            crate::db::meetings::get_meeting(db.connection(), &meeting)
                .unwrap()
                .end_time
        };
        read_only(true);
        assert!(meetings::end_meeting(meeting.clone(), state(), handle())
            .await
            .is_err());
        assert!(ended_at().is_none());
        assert!(
            meetings::start_meeting(None, None, None, None, state(), handle())
                .await
                .is_err()
        );
        assert!(state().require_meeting(&meeting).is_err());
        read_only(false);
        let (one, two) = tokio::join!(
            meetings::end_meeting(meeting.clone(), state(), handle()),
            meetings::end_meeting(meeting.clone(), state(), handle()),
        );
        one.unwrap();
        two.unwrap();
        let end = ended_at().unwrap();
        meetings::end_meeting(meeting.clone(), state(), handle())
            .await
            .unwrap();
        assert_eq!(ended_at().unwrap(), end);
        assert_eq!(drains.load(std::sync::atomic::Ordering::SeqCst), 1);
        println!("NexQ-E2E one drain, failed save retried, simultaneous window closes idempotent");
        let other = start().await;
        assert_ne!(meeting, other);
        let next = state().begin_capture(&other).unwrap();
        assert!(
            !cancel_generation(Some("a".into()), Some(meeting.clone()), handle(), state())
                .await
                .unwrap()
        );
        assert!(crate::commands::audio_commands::stop_capture(
            handle(),
            Some(false),
            meeting.clone()
        )
        .await
        .is_err());
        assert_eq!(
            meetings::get_live_meeting_id(state()).as_ref(),
            Some(&other)
        );
        assert!(meetings::end_meeting(meeting, state(), handle())
            .await
            .is_err());
        publish_line(app.handle(), &owner, "Them", "delayed", &speech[1]);
        assert!(lines.lock().unwrap().is_empty());
        assert!(engine_text().trim().is_empty());
        assert_eq!(
            state()
                .agent_sessions
                .usage(&SessionScope::Live(other.clone()))
                .requests,
            0
        );
        publish_line(app.handle(), &next, "Them", "current", &speech[0]);
        assert_eq!(lines.lock().unwrap().len(), 1);
        assert_eq!(lines.lock().unwrap()[0]["meeting_id"], other);
        assert!(engine_text().contains(&speech[0].text));
        assert!(ends.lock().unwrap().is_empty());
        assert!(tokens.lock().unwrap().is_empty());
        meetings::end_meeting(other, state(), handle())
            .await
            .unwrap();
        println!(
            "NexQ-E2E old speech and stale end rejected, next meeting receives its own speech"
        );
    });
}
