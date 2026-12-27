//! Ownership is fixed before a recognizer can produce output. Never infer the
//! recipient from the foreground meeting when a result finally arrives.
use super::{AppState, CloseStep, MeetingPhase};
use crate::user_error::UserError;
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub(crate) struct SpeechOwner {
    pub meeting_id: String,
    // Native streams get a new generation on every device restart. Browser
    // recognition has its own lifecycle, independent of native device swaps.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capture_id: Option<u64>,
}

#[derive(Clone, Serialize)]
pub(crate) struct SpeechEvent<'a, T> {
    #[serde(flatten)]
    owner: &'a SpeechOwner,
    #[serde(flatten)]
    payload: T,
}

impl SpeechOwner {
    pub fn browser(meeting_id: String) -> Self {
        Self {
            meeting_id,
            capture_id: None,
        }
    }

    pub fn event<T: Serialize>(&self, payload: T) -> SpeechEvent<'_, T> {
        SpeechEvent {
            owner: self,
            payload,
        }
    }

    pub fn current(&self, state: &AppState) -> bool {
        state.live_meeting.lock().is_ok_and(|live| {
            live.as_ref().is_some_and(|m| {
                m.id == self.meeting_id
                    && match self.capture_id {
                        Some(id) => m.capture == Some(id),
                        None => m.accepting(),
                    }
            })
        })
    }

    // Lock the destination before validating. start_meeting clears the engine
    // under this same lock, so an old writer can never follow that reset.
    pub fn with_engine<T>(
        &self,
        state: &AppState,
        apply: impl FnOnce(&mut crate::intelligence::IntelligenceEngine) -> T,
    ) -> Result<T, UserError> {
        let intel = state
            .intelligence
            .as_ref()
            .ok_or_else(UserError::not_ready)?;
        let mut engine = intel.lock().map_err(|_| UserError::busy())?;
        if !self.current(state) {
            return Err(UserError::new("ai.cancelled"));
        }
        Ok(apply(&mut engine))
    }
}

impl AppState {
    /// Closing fences new work but leaves the current capture attached until
    /// the drain completes. Repeating End after a failed save is idempotent.
    pub(crate) fn begin_close(&self, id: &str) -> Result<CloseStep, UserError> {
        let mut live = self.live_meeting.lock().map_err(|_| UserError::busy())?;
        let Some(meeting) = live.as_mut() else {
            return Ok(CloseStep::Finished);
        };
        if meeting.id != id {
            return Err(UserError::new("ai.cancelled"));
        }
        if meeting.phase == MeetingPhase::Drained {
            return Ok(CloseStep::Save);
        }
        meeting.phase = MeetingPhase::Draining;
        Ok(CloseStep::Drain)
    }

    // Callers hold meeting_transition from admission to the end of device
    // setup/teardown. Old workers can finish during the drain, never after it.
    pub(crate) fn require_meeting(&self, id: &str) -> Result<(), UserError> {
        if self
            .live_meeting
            .lock()
            .map_err(|_| UserError::busy())?
            .as_ref()
            .is_some_and(|m| m.id == id && m.accepting())
        {
            Ok(())
        } else {
            Err(UserError::new("ai.cancelled"))
        }
    }

    pub(crate) fn begin_capture(&self, id: &str) -> Result<SpeechOwner, UserError> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let mut live = self.live_meeting.lock().map_err(|_| UserError::busy())?;
        let m = live
            .as_mut()
            .filter(|m| m.id == id && m.accepting())
            .ok_or_else(|| UserError::new("ai.cancelled"))?;
        m.capture = Some(NEXT.fetch_add(1, Ordering::Relaxed));
        Ok(SpeechOwner {
            meeting_id: m.id.clone(),
            capture_id: m.capture,
        })
    }

    pub(crate) fn capture_owner(&self) -> Option<SpeechOwner> {
        let live = self.live_meeting.lock().ok()?;
        let m = live.as_ref()?;
        Some(SpeechOwner {
            meeting_id: m.id.clone(),
            capture_id: Some(m.capture?),
        })
    }

    pub(crate) fn finish_capture(&self, id: &str) {
        if let Ok(mut live) = self.live_meeting.lock() {
            if let Some(m) = live.as_mut().filter(|m| m.id == id) {
                m.capture = None;
                if m.phase == MeetingPhase::Draining {
                    m.phase = MeetingPhase::Drained;
                }
            }
        }
    }

    pub(crate) fn detach_meeting(&self, id: &str) -> Result<(), UserError> {
        let mut live = self.live_meeting.lock().map_err(|_| UserError::busy())?;
        if live.as_ref().is_some_and(|m| m.id != id) {
            return Err(UserError::new("ai.cancelled"));
        }
        *live = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::intelligence::IntelligenceEngine;
    use crate::state::LiveMeeting;
    use std::sync::{Arc, Barrier, Mutex};

    fn open(state: &AppState, id: &str) -> SpeechOwner {
        state
            .intelligence
            .as_ref()
            .unwrap()
            .lock()
            .unwrap()
            .clear_session();
        *state.live_meeting.lock().unwrap() = Some(LiveMeeting::new(id.into(), 0));
        state.begin_capture(id).unwrap()
    }

    fn fixture() -> Arc<AppState> {
        let mut state = AppState::new();
        state.intelligence = Some(Arc::new(Mutex::new(IntelligenceEngine::new())));
        Arc::new(state)
    }

    fn line(owner: &SpeechOwner, state: &AppState, text: &str) -> bool {
        owner
            .with_engine(state, |engine| {
                engine.push_transcript(text.into(), "Them".into(), 10, true);
            })
            .is_ok()
    }

    #[test]
    fn delayed_native_and_browser_finals_cannot_write_to_the_next_meeting() {
        let state = fixture();
        let a = open(&state, "A");
        let browser = SpeechOwner::browser("A".into());
        assert!(line(&a, &state, "before drain"));
        let b = Arc::new(Barrier::new(2));
        let worker = {
            let state = state.clone();
            let b = b.clone();
            std::thread::spawn(move || {
                b.wait();
                assert!(!line(&a, &state, "late native"));
                assert!(!line(&browser, &state, "late browser"));
            })
        };
        state.detach_meeting("A").unwrap();
        let current = open(&state, "B");
        assert!(state.begin_capture("A").is_err());
        assert!(state.require_meeting("A").is_err());
        assert!(state.detach_meeting("A").is_err());
        state.finish_capture("A");
        assert_eq!(state.capture_owner().as_ref(), Some(&current));
        b.wait();
        assert!(line(&current, &state, "current voice"));
        worker.join().unwrap();
        let text = current
            .with_engine(&state, |engine| engine.get_all_transcript())
            .unwrap();
        assert!(
            text.contains("current voice") && !text.contains("late") && !text.contains("drain"),
            "{text}"
        );
    }

    #[test]
    fn closing_fences_new_work_before_drain_and_a_retry_cannot_close_the_next_owner() {
        let state = fixture();
        let a = open(&state, "A");
        state.begin_close("A").unwrap();
        assert!(state.require_meeting("A").is_err());
        assert!(state.begin_capture("A").is_err());
        assert!(line(&a, &state, "drain"));
        state.finish_capture("A");
        assert!(!line(&a, &state, "retired"));
        state.begin_close("A").unwrap();
        state.detach_meeting("A").unwrap();
        let b = open(&state, "B");
        assert!(state.begin_close("A").is_err());
        assert!(state.require_meeting("B").is_ok());
        assert!(line(&b, &state, "fresh"));
    }

    #[test]
    fn simultaneous_windows_resume_close_without_repeating_confirmed_work() {
        let state = fixture();
        let a = open(&state, "A");
        let browser = SpeechOwner::browser("A".into());
        assert!(browser.current(&state));
        assert_eq!(state.begin_close("A").unwrap(), CloseStep::Drain);
        assert!(!browser.current(&state));
        // Timeout before the last native frame. Asking again must still drain.
        assert_eq!(state.begin_close("A").unwrap(), CloseStep::Drain);
        assert!(a.current(&state));
        state.finish_capture("A");
        assert!(!a.current(&state));
        for _ in 0..2 {
            // A failed write can retry without stopping the devices again.
            assert_eq!(state.begin_close("A").unwrap(), CloseStep::Save);
            assert!(state.begin_capture("A").is_err());
        }
        state.detach_meeting("A").unwrap();
        assert_eq!(state.begin_close("A").unwrap(), CloseStep::Finished);
        let b = open(&state, "B");
        assert!(state.begin_close("A").is_err());
        assert!(b.current(&state));
    }

    #[test]
    fn a_racing_restart_is_either_drained_or_denied_and_never_attaches_to_the_next_meeting() {
        let state = fixture();
        for n in 0..64 {
            let a = open(&state, "A");
            let barrier = Arc::new(Barrier::new(2));
            let restart = {
                let barrier = barrier.clone();
                let state = state.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    state.begin_capture("A").ok()
                })
            };
            barrier.wait();
            state.begin_close("A").unwrap();
            let last = restart.join().unwrap().unwrap_or(a);
            assert!(last.current(&state));
            assert!(state.begin_capture("A").is_err());
            state.finish_capture("A");
            state.detach_meeting("A").unwrap();
            let b = open(&state, "B");
            assert!(!line(&last, &state, "retired"), "step {n}");
            assert!(line(&b, &state, "new"));
            state.detach_meeting("B").unwrap();
        }
    }

    #[test]
    fn same_meeting_restarts_retire_each_generation_without_losing_the_drain() {
        let state = fixture();
        let mut owner = open(&state, "A");
        for _ in 0..64 {
            let event =
                serde_json::to_value(owner.event(serde_json::json!({"segment": {"text": "ok"}})))
                    .unwrap();
            assert_eq!(event["meeting_id"], "A");
            assert_eq!(event["capture_id"], owner.capture_id.unwrap());
            assert_eq!(event["segment"]["text"], "ok");
            assert!(line(&owner, &state, "drain"));
            state.finish_capture("A");
            assert!(!line(&owner, &state, "after stop"));
            let next = state.begin_capture("A").unwrap();
            assert!(next.capture_id > owner.capture_id);
            assert!(!line(&owner, &state, "after restart"));
            assert!(SpeechOwner::browser("A".into()).current(&state));
            owner = next;
        }
    }
}
