//! Run alone with two short synthetic Russian questions, CUDA and a signed-in
//! subscription profile. The meeting exists only in memory. No audio, account
//! data, model output or real meeting history is written by this test.
use super::*;
use crate::llm::{cli_agent::profile, provider::StreamTokenPayload, LLMRouter};
use serde_json::json;
use std::{path::PathBuf, sync::Mutex, time::Duration};
use tauri::{Listener, Manager};

#[test]
#[ignore = "needs synthetic CUDA fixtures, NEXQ_TEST_PROFILE_ROOT, NEXQ_TEST_FAST and a dedicated process"]
fn cuda_to_codex_live_meeting() {
    let root = PathBuf::from(std::env::var_os("NEXQ_TEST_PROFILE_ROOT").unwrap());
    profile::init(&root, &json!({"codex_cli":{"isolated_profile":true}}));
    let speech = crate::stt::gigaam::dual_cuda_transcripts();
    let question = &speech[1];
    assert!(!question.trim().is_empty());
    let mut state = AppState::new();
    state.intelligence = Some(Arc::new(Mutex::new(IntelligenceEngine::new())));
    state.context = Some(Arc::new(Mutex::new(crate::context::ContextManager::new())));
    *state.live_meeting.lock().unwrap() = Some(crate::state::LiveMeeting {
        id: "fixture".into(),
        start_ms: 1_700_000_000_000,
    });
    let kind = CliAgentKind::Codex;
    let mut llm = LLMRouter::new();
    llm.set_provider(serde_json::from_value(json!({"provider_type":kind.provider_id()})).unwrap())
        .unwrap();
    state.llm = Some(Arc::new(Mutex::new(llm)));
    state.cli_settings.set_active(kind);
    let mut cfg = state.cli_settings.config(kind);
    cfg.fast_model = std::env::var("NEXQ_TEST_FAST").unwrap();
    state.cli_settings.set_config(kind, cfg.clone());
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
    let transcript =
        json!([{"id":"speech","text":question,"speaker":"Them","timestamp_ms":154000}]).to_string();
    let mut history = json!({"meetingId":"fixture","turns":[]});
    tauri::async_runtime::block_on(async {
        for (mode, id) in [("Assist", "a"), ("Shorten", "b")] {
            let tier = crate::llm::cli_agent::manager::tier_for(
                mode,
                &SessionScope::Live("fixture".into()),
                &cfg,
            );
            let (selected, effort) = cfg.model_for(tier);
            let target = AgentTarget {
                provider: kind,
                selected: selected.into(),
                effort: effort.into(),
                thinking: cfg.thinking_for(tier),
                listed: None,
            };
            tokio::time::timeout(
                Duration::from_secs(100),
                generate_assist(
                    mode.into(),
                    None,
                    Some(transcript.clone()),
                    Some(id.into()),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(serde_json::from_value(history).unwrap()),
                    None,
                    Some(target),
                    None,
                    None,
                    None,
                    None,
                    app.handle().clone(),
                    app.state::<AppState>(),
                ),
            )
            .await
            .unwrap()
            .unwrap();
            let mut answer = String::new();
            for token in tokens.lock().unwrap().drain(..) {
                assert_eq!(token.meeting_id.as_deref(), Some("fixture"));
                assert_eq!(token.request_id.as_deref(), Some(id));
                answer.push_str(&token.token);
            }
            assert!(!answer.trim().is_empty());
            println!(
                "NexQ-E2E {mode}: {} answer characters, owner and request verified",
                answer.chars().count()
            );
            history = json!({"meetingId":"fixture","subjectId":id,
                "turns":[{"requestId":id,"question":question,"answer":answer,"hadImages":false}]});
        }
    });
}
