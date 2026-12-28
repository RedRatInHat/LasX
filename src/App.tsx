import { Suspense, useEffect, useCallback, useState, useRef } from "react";
import { getLiveMeetingId } from "./lib/ipc";
import { ROOM_MIC_EVENT, type RoomMicEvent, emptyAssistChoices, endedMeetingState, meetingClosing, meetingGuard, useMeetingStore } from "./stores/meetingStore";
import { useConfigStore } from "./stores/configStore";
import { useAIActionsStore, watchSavedActionConfigs } from "./stores/aiActionsStore";
import { useSourcesStore } from "./stores/sourcesStore";
import { useWorkspaceStore, watchWorkspaces } from "./stores/workspaceStore";
import { watchWorkspaceChats } from "./stores/workspaceChatStore";
import { useScenarioStore, watchSavedScenarios } from "./stores/scenarioStore";
import { ToastContainer } from "./components/Toast";
import {
  DemoBadge,
  DemoPicker,
  FirstRunWizard,
  LauncherView,
  OverlayResizeHandles,
  OverlayView,
  SelectionToolbar,
  SettingsOverlay,
  StarPrompt,
  UpdateDialog,
  preloadForWindow,
} from "./lazyViews";
import { showToast } from "./stores/toastStore";
import { unlistenerBag } from "./lib/unlistenerBag";
import { watchAssistAreaEdits } from "./lib/assistCapture";
import { meetingIsStarting, meetingRuns } from "./lib/meetingRuns";
import { SttSetupBlockedError } from "./lib/sttSetup";
import i18n, { useT } from "./i18n";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { UpdateReadyToast } from "./components/UpdateToast";
import { StoreRecoveryNotice } from "./components/StoreRecoveryNotice";
import { NoticeStack } from "./components/NoticeStack";
import { DatabaseDamageNotice } from "./components/DatabaseDamageNotice";
import { RetentionNotice } from "./components/RetentionNotice";
import { useTheme } from "./hooks/useTheme";
import { useGlobalShortcut } from "./hooks/useGlobalShortcut";
import { useTranslation } from "./hooks/useTranslation";
import { useTraySync } from "./hooks/useTraySync";
import { useStealthCursor } from "./hooks/useStealthCursor";
import { useUpdater } from "./hooks/useUpdater";
import { useAgentFallbackToast } from "./hooks/useAgentFallbackToast";
import { refreshCliModelsOnStart } from "./stores/agentStore";
import { useTranslationStore } from "./stores/translationStore";
import { useWindowPlacement } from "./hooks/useWindowPlacement";
import { ActiveMeetingProvider } from "./components/ActiveMeetingProvider";
import { TitleBar } from "./components/TitleBar";
import { initMeetingSpeakers, resetMeetingScopedStores } from "./stores/resetMeeting";
import { listen } from "@tauri-apps/api/event";
import { stopMeetingInWindow } from "./lib/meetingWindow";
import type { AppView, Meeting, AudioMode, AIScenario, StopMeetingEvent, WindowMeetingEndedEvent } from "./lib/types";
import { useDemoShortcut } from "./demo/useDemoShortcut";
import { useDemoStore } from "./demo/demoStore";
import { openSettingsTab } from "./settings/settingsNav";
import { SCREENSHOT_EVENT, leaveSettingsForAsk } from "./lib/screenCapture";
import { SHOW_MEETING_OVERLAY_EVENT, consumeQuietStart, noteMeetingWindow, showLauncherWindow, showMeetingOverlay, showOverlayWindow, waitForOverlayMeeting } from "./lib/windows";
import type { ShowMeetingOverlayPayload } from "./lib/windows";
import { logToFile } from "./lib/logger";
import { shouldToastMaterial } from "./workspace/materialNotice";
import { noteVocabularyDropped } from "./lib/vocabularyNotice";
import { emitOverlayMeetingReady, onWorkspaceMaterialUnavailable, onAudioCaptureStatus, onAudioCaptureStopped, onCaptureWarning, onSTTVocabularyDropped, onOverlayMeetingReady, onStealthModeChanged, onMeetingTitleChanged } from "./lib/events";
import { backendTextNow } from "./lib/backendMessage";
import { usePostMeeting } from "./hooks/usePostMeeting";
import { useWorkspaceOpenRequests } from "./launcher/useWorkspaceOpenRequests";
import { useLiveMeetingTitle } from "./hooks/useLiveMeetingTitle";
import { usePostMeetingNotice } from "./hooks/usePostMeetingNotice";
import { useJobs } from "./hooks/useJobs";
import { useDetectedMeetings } from "./hooks/useDetectedMeetings";
import { useMeetingAiCheckNotice } from "./hooks/useMeetingAiCheckNotice";
import { createCaptureStatusHandler } from "./lib/captureStatus";

// This window's views start loading as the script runs, before React has rendered anything.
preloadForWindow();

/** No spinner: while a view loads the window shows its own background, then the view. */
const Quiet = ({ children }: { children: React.ReactNode }) => <Suspense fallback={null}>{children}</Suspense>;

function App() {
  const t = useT("app");
  const currentView = useMeetingStore((s) => s.currentView);
  const isDemoActive = useDemoStore((s) => s.isDemoActive);
  const pickerOpen = useDemoStore((s) => s.pickerOpen);
  const settingsOpen = useMeetingStore((s) => s.settingsOpen);
  const setSettingsOpen = useMeetingStore((s) => s.setSettingsOpen);
  const setCurrentView = useMeetingStore((s) => s.setCurrentView);
  const loadRecentMeetings = useMeetingStore((s) => s.loadRecentMeetings);
  // Changes on every new meeting → used as a React key to remount overlay UI
  // so local component state (open panels, tabs, layout) is reset too.
  const activeMeetingId = useMeetingStore((s) => s.activeMeeting?.id ?? "");
  const firstRunCompleted = useConfigStore((s) => s.firstRunCompleted);
  const configLoaded = useConfigStore((s) => s._loaded);
  const loadConfig = useConfigStore((s) => s.loadConfig);

  // Wire up theme and global shortcuts
  useTheme();
  useGlobalShortcut();

  // Demo mode keyboard shortcut (Ctrl+Shift+D)
  useDemoShortcut();

  // Translation event subscriptions (needed for SelectionToolbar in all views)
  useTranslation();

  // Sync frontend state to system tray icon & menu
  useTraySync();

  // Background updates — the loop runs only in the launcher window
  useUpdater();

  // Tray notification toasts for meeting start/stop
  // Tray notifications removed — LauncherView/OverlayView/StatusBar already show meeting toasts

  // Load persisted config from Tauri store on app start
  useEffect(() => {
    loadConfig();
    useAIActionsStore.getState().loadConfigs();
    useSourcesStore.getState().load();
    // Workspaces load in both windows and follow every change.
    void useWorkspaceStore.getState().load();
    watchWorkspaces().catch(() => {});
    useTranslationStore.getState().loadConfig().then(async () => {
      // Sync backend translation provider with persisted frontend setting
      const { provider } = useTranslationStore.getState();
      if (provider) {
        try {
          const { setTranslationProvider, getApiKey } = await import("./lib/ipc");
          // Microsoft needs region to authenticate — load from credential store
          let region: string | undefined;
          if (provider === "microsoft") {
            try {
              region = (await getApiKey("translation_microsoft_region")) || undefined;
            } catch { /* region not stored yet */ }
          }
          await setTranslationProvider(provider, region).catch(() => {});
        } catch { /* non-critical on startup */ }
      }
    });
    // Load scenario config (custom scenarios, overrides, active scenario)
    useScenarioStore.getState().loadScenarioConfig();
  }, [loadConfig]);

  // Settings the other window saves reach this one (scenarios, AI actions).
  useEffect(() => {
    const watching = [
      watchSavedScenarios().catch((e) => {
        console.warn("[App] Could not start watching scenarios saved by the other window:", e);
        return undefined;
      }),
      watchSavedActionConfigs().catch((e) => {
        console.warn("[App] Could not start watching AI settings saved by the other window:", e);
        return undefined;
      }),
    ];
    return () => {
      watching.forEach((w) => w.then((stop) => stop?.()));
    };
  }, []);

  // Load recent meetings on app start
  useEffect(() => {
    loadRecentMeetings();
  }, [loadRecentMeetings]);

  // Detect which Tauri window we're in ("launcher" or "overlay")
  const [windowLabel, setWindowLabel] = useState<string>("");
  // Size and place of each window come back as the user left them (never from demo mode).
  useWindowPlacement(windowLabel, { enabled: configLoaded, paused: isDemoActive });
  // Chat answers keep arriving while another page is open (launcher window only).
  useEffect(() => {
    if (windowLabel === "launcher") void watchWorkspaceChats();
  }, [windowLabel]);
  useEffect(() => {
    import("@tauri-apps/api/webviewWindow").then(({ getCurrentWebviewWindow }) => {
      const label = getCurrentWebviewWindow().label;
      setWindowLabel(label);
      // Overlay window: transparent CSS (tauri.conf.json already sets transparent:true)
      if (label === "overlay") {
        document.body.style.background = "transparent";
        document.documentElement.style.background = "transparent";
      }
    });
  }, []);
  // OVERLAY window: stealth mode keeps the arrow cursor across the whole window.
  useStealthCursor(windowLabel);

  // LAUNCHER window: the meeting runs in the overlay window. When a meeting
  // starts (or anything asks this window for the meeting view), bring the
  // overlay up and keep the dashboard here, so showing the launcher again
  // never shows a second, unpinned copy of the meeting.
  // Demo mode is the exception: it is a local simulation (its stores live only
  // in this window), so the overlay view is drawn right here and must stay.
  useEffect(() => {
    if (windowLabel !== "launcher") return;
    if (currentView === "overlay" && !isDemoActive) {
      useMeetingStore.getState().setCurrentView("launcher");
      if (!consumeQuietStart()) showMeetingOverlay().catch(() => {});
    }
  }, [currentView, windowLabel, isDemoActive]);

  // OVERLAY window: show the meeting overlay on request (launcher RETURN,
  // Ctrl+B, tray "Show Overlay"). It renders only its own view, so switch to
  // the meeting first; with no meeting running, show the launcher instead.
  useEffect(() => {
    if (windowLabel !== "overlay") return;
    const show = async (e?: { payload?: ShowMeetingOverlayPayload | null }) => {
      // A meeting the launcher has only just started reaches this window as a
      // separate event, handled asynchronously (stores reset, scenarios read):
      // the request can come first, and is not "no meeting running".
      const running = await waitForOverlayMeeting(e?.payload?.meetingId);
      const store = useMeetingStore.getState();
      if (!running || !store.activeMeeting) {
        showLauncherWindow().catch(() => {});
        return;
      }
      if (store.currentView !== "overlay" && store.currentView !== "settings") store.setCurrentView("overlay");
      showOverlayWindow().catch(() => {});
    };
    const bag = unlistenerBag();
    listen<ShowMeetingOverlayPayload | null>(SHOW_MEETING_OVERLAY_EVENT, show).then(bag.push);
    listen("tray_show_overlay", () => show()).then(bag.push);
    // The frame remains interactive while Settings covers the meeting controls.
    watchAssistAreaEdits().then(bag.push);
    return bag.stop;
  }, [windowLabel]);

  // OVERLAY window: a captured screenshot goes to the Ask box, which Settings
  // covers: go back to the meeting view first.
  useEffect(() => {
    if (windowLabel !== "overlay") return;
    const onScreenshot = (e: Event) => {
      if (leaveSettingsForAsk()) e.preventDefault();
    };
    window.addEventListener(SCREENSHOT_EVENT, onScreenshot);
    return () => window.removeEventListener(SCREENSHOT_EVENT, onScreenshot);
  }, [windowLabel]);

  // LAUNCHER window: listen for nexq:meeting_ended from overlay, show self + reset state
  useEffect(() => {
    if (windowLabel !== "launcher") return;
    let unlisten: (() => void) | undefined;
    listen<WindowMeetingEndedEvent>("nexq:meeting_ended", (event) => {
      useMeetingStore.getState().loadRecentMeetings().catch(() => {});
      // On a broadcast stop each window completes its own save. An earlier
      // acknowledgement from the other window must never tear ours down.
      if (event.payload?.everyWindow || event.payload?.idleFor) return;
      const ended = event.payload?.meetingId;
      const { activeMeeting: active, meetingStarting } = useMeetingStore.getState();
      // Anonymous notices are for the demo/updater. Never borrow a live ID.
      if (active ? ended !== active.id : meetingStarting || !!ended) return;
      useMeetingStore.setState({ ...endedMeetingState(), currentView: "launcher" });
      if (ended && active) void resetMeetingScopedStores(meetingGuard());
      showLauncherWindow().catch(() => {});
    }).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, [windowLabel]);

  // Every window: a new AI title shows where the meeting is listed
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    onMeetingTitleChanged((e) => useMeetingStore.getState().applyMeetingTitle(e.meeting_id, e.title))
      .then((fn) => { if (cancelled) fn(); else unlisten = fn; })
      .catch(() => {});
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  // LAUNCHER window: a brief source or a chat answer asks to open a meeting, document or file
  useWorkspaceOpenRequests(windowLabel === "launcher");

  // LAUNCHER window: summary, final title and export once a meeting ends
  usePostMeeting(windowLabel === "launcher");
  usePostMeetingNotice(windowLabel === "launcher");

  // LAUNCHER window: a provisional AI title while the meeting runs (cloud and CLI providers only)
  useLiveMeetingTitle(windowLabel === "launcher");
  useJobs(windowLabel === "launcher");

  // LAUNCHER window: meetings that start from a detected call (Start, or "Start automatically"), Undo and Open
  useDetectedMeetings(windowLabel === "launcher");

  // A file or tool could not be used: one warning, in the window the person is looking at
  // (the meeting window during a meeting, else the launcher).
  useEffect(() => {
    if (windowLabel !== "launcher" && windowLabel !== "overlay") return;
    let unlisten: (() => void) | undefined;
    let gone = false;
    onWorkspaceMaterialUnavailable((e) => {
      const running = !!useMeetingStore.getState().activeMeeting;
      if (shouldToastMaterial(windowLabel, running, e.meeting_id)) showToast(backendTextNow(e), "warning");
    })
      .then((fn) => (gone ? fn() : (unlisten = fn)))
      .catch(() => {});
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [windowLabel]);

  // Both windows: the in-person meeting's room microphone, changed in either one. The launcher
  // restarts the capture on it (useAudioConfigSync); the overlay shows it.
  useEffect(() => {
    if (windowLabel !== "launcher" && windowLabel !== "overlay") return;
    let unlisten: (() => void) | undefined;
    let gone = false;
    listen<RoomMicEvent>(ROOM_MIC_EVENT, ({ payload }) => {
      const state = useMeetingStore.getState();
      if (payload?.meetingId && payload.meetingId === state.activeMeeting?.id && !meetingClosing(state)
        && typeof payload.deviceId === "string") {
        useMeetingStore.setState({ roomMic: payload.deviceId });
      }
    })
      .then((fn) => (gone ? fn() : (unlisten = fn)))
      .catch(() => {});
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [windowLabel]);

  // LAUNCHER window: record that the overlay took the meeting (decides which
  // window persists overlay-edited data when the meeting ends)
  useEffect(() => {
    if (windowLabel !== "launcher") return;
    let unlisten: (() => void) | undefined;
    onOverlayMeetingReady(({ meetingId }) => {
      if (meetingId) useMeetingStore.getState().setOverlayMeetingId(meetingId);
    }).then((fn) => { unlisten = fn; });
    return () => { unlisten?.(); };
  }, [windowLabel]);

  // OVERLAY window: when currentView->"launcher", hide self + show launcher
  // Not on the first render: the overlay starts in "launcher" and is hidden, and showing the launcher then
  // would put it on screen at its default place before its saved place is back.
  const overlayViewSeen = useRef(false);
  useEffect(() => {
    if (windowLabel !== "overlay") return;
    const first = !overlayViewSeen.current;
    overlayViewSeen.current = true;
    if (first) return;
    if (currentView === "launcher") {
      showLauncherWindow().catch(() => {});
    }
  }, [currentView, windowLabel]);

  // Close also fences a start waiting on scenario, module or native I/O.
  useEffect(() => {
    const unlisteners = unlistenerBag();
    let disposed = false;
    let received = 0;
    let admitted = 0;
    // A stop can even precede completion of the first identity check.
    const retired = new Set<string>();
    const dispose = () => { disposed = true; unlisteners.stop(); };
    if (windowLabel !== "overlay" && windowLabel !== "launcher") return dispose;
    listen<StopMeetingEvent>("tray_stop_meeting", ({ payload }) => {
      if (disposed) return;
      if (payload?.meetingId) retired.add(payload.meetingId);
      stopMeetingInWindow(windowLabel, payload).catch((err) => {
        console.error("[App] Tray stop meeting failed:", err);
        // The meeting stays open (e.g. transcript lines not saved yet): say why.
        showToast(err instanceof Error ? err.message : i18n.t("app:app.couldntEndMeeting"), "error");
      });
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<{ meetingId: string }>("nexq:meeting_closing", ({ payload }) => {
      if (disposed || !payload?.meetingId) return;
      retired.add(payload.meetingId);
      const state = useMeetingStore.getState();
      if (state.activeMeeting?.id === payload.meetingId && !meetingClosing(state)) {
        useMeetingStore.setState({ closing: { meetingId: payload.meetingId } });
      }
    }).then(fn => unlisteners.push(fn));

    if (windowLabel !== "overlay") return dispose;
    listen<{ meeting: Meeting; audioMode: AudioMode; aiScenario: AIScenario; aiScenarioName?: string | null; roomMic?: string | null; workspaceId?: string; borrowed?: string[] }>(
      "nexq:meeting_started",
      async (e) => {
        const { meeting, audioMode, aiScenario, aiScenarioName, roomMic, borrowed } = e.payload;
        const startedAt = Date.now();
        // Window notifications can be delayed, duplicated or overtaken while
        // loading the scenario. Only the admitted native meeting may reset us.
        // Order by arrival, then admit only a verified candidate. A slow
        // identity lookup cannot advance the watermark past a newer start.
        const version = ++received;
        const live = () => getLiveMeetingId().catch(() => null);
        if ((await live()) !== meeting.id || disposed || retired.has(meeting.id) || version <= admitted) return;
        admitted = version;
        if (useMeetingStore.getState().activeMeeting?.id === meeting.id) return;
        const current = () => !disposed && admitted === version && !retired.has(meeting.id);
        await useScenarioStore.getState().loadScenarioConfig();
        if (!current() || (await live()) !== meeting.id || !current()) return;
        useMeetingStore.setState({ activeMeeting: null, isRecording: false, closing: null, speechCapture: null, ...emptyAssistChoices });
        if (!await resetMeetingScopedStores(current) || !current()) return;
        if ((await live()) !== meeting.id || !current()) return;
        initMeetingSpeakers(audioMode);
        useMeetingStore.setState({
          activeMeeting: meeting,
          ...emptyAssistChoices,
          activeBorrowed: borrowed ?? [],
          currentView: "overlay",
          audioMode,
          aiScenario,
          aiScenarioName: aiScenarioName ?? null,
          roomMic: roomMic ?? null,
          isRecording: true,
          meetingStartTime: startedAt,
          elapsedMs: 0,
          lastPersistedIndex: 0,
          selectedMeetingId: null,
          unfinishedMeeting: null,
          settingsOpen: false,
        });
        useMeetingStore.getState().startTimer();
        // Then tell the launcher this window owns the meeting's speaker/bookmark data.
        emitOverlayMeetingReady(meeting.id).catch(() => {});
      }
    ).then(fn => unlisteners.push(fn));
    return dispose;
  }, [windowLabel]);

  // Toast when Claude is unavailable and requests move to the fallback provider
  useAgentFallbackToast(windowLabel);

  // Toast when the AI does not answer the check made as a meeting starts
  useMeetingAiCheckNotice();

  // Claude's model catalog: asked once per app start by the launcher (no
  // model call); the overlay gets it through the persisted config store.
  useEffect(() => {
    if (configLoaded && windowLabel === "launcher") refreshCliModelsOnStart();
  }, [configLoaded, windowLabel]);

  const previousView = useMeetingStore((s) => s.previousView);

  // Listen for Escape key to close settings
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (currentView === "settings") {
          // Return to the view settings was opened from
          setCurrentView(previousView || "launcher");
        } else if (settingsOpen) {
          setSettingsOpen(false);
        }
      }
    },
    [currentView, settingsOpen, setCurrentView, setSettingsOpen, previousView]
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  // Tray actions that belong to one window: the launcher's (it starts every meeting, moves both windows and
  // holds Settings). A tray click reaches every window, so the other one must not handle them too. Needs the
  // window's label: an effect that read it while it was still "" never ran "Bring windows" and let the meeting
  // window start a second meeting.
  useEffect(() => {
    if (windowLabel !== "launcher") return;
    const unlisteners = unlistenerBag();

    listen("tray_start_meeting", () => {
      // Never a second meeting: one is running or starting (the tray shows Start only while idle).
      const meetings = useMeetingStore.getState();
      if (meetingRuns()) {
        showMeetingOverlay().catch(() => {});
        return;
      }
      if (meetingIsStarting()) return;
      // The windows stay as they are until the meeting runs (then the launcher swaps them). When the start fails,
      // the reason is shown here, so this window must be the one in front.
      meetings.startMeetingFlow().catch((err) => {
        console.error("[App] Tray start meeting failed:", err);
        showLauncherWindow().catch(() => {});
        // A side that needs setup was already told, with a button to its settings.
        if (err instanceof SttSetupBlockedError) return;
        showToast(err instanceof Error ? err.message : i18n.t("app:app.couldntStartMeeting"), "error");
      });
    }).then((unlisten) => unlisteners.push(unlisten));

    listen("tray_bring_windows", () => {
      import("./lib/windowReset").then((m) => m.resetWindowPositions("cursor")).catch(() => {});
    }).then((unlisten) => unlisteners.push(unlisten));

    // Also the voice note card's "Open settings", which names the page to open.
    listen<unknown>("tray_open_settings", (event) => {
      // Use getState() to avoid stale closure captures
      const tab = typeof event?.payload === "string" ? event.payload : undefined;
      useMeetingStore.getState().openSettings(tab);
      // Settings may already be open on another page: it listens for this.
      if (tab) openSettingsTab(tab);
    }).then((unlisten) => unlisteners.push(unlisten));

    return () => unlisteners.stop();
  }, [windowLabel]);

  // Listen for the tray actions every window handles, and the capture events of the backend
  useEffect(() => {
    const unlisteners = unlistenerBag();

    listen("tray_toggle_mic", () => {
      useConfigStore.getState().toggleMuteYou();
    }).then((unlisten) => unlisteners.push(unlisten));

    listen("tray_toggle_system", () => {
      useConfigStore.getState().toggleMuteThem();
    }).then((unlisten) => unlisteners.push(unlisten));

    listen("tray_toggle_stealth", () => {
      const store = useMeetingStore.getState();
      const willHide = !store.overlayHidden;
      store.toggleOverlayHidden();
      // Hide/show the overlay window (screen-share stealth is a separate setting)
      import("@tauri-apps/api/webviewWindow").then(async ({ WebviewWindow }) => {
        const overlay = await WebviewWindow.getByLabel("overlay");
        if (overlay) {
          if (willHide) {
            await overlay.hide().catch(() => {});
            await noteMeetingWindow(false);
          } else {
            logToFile("info", "tray", "Hide Overlay toggled: showing the overlay window");
            await noteMeetingWindow(true);
            await overlay.show().catch(() => {});
          }
        }
      }).catch(() => {});
    }).then((unlisten) => unlisteners.push(unlisten));

    onCaptureWarning((warning) => {
      // A warning of the backend has a code the window translates; the others are text the windows made.
      showToast(backendTextNow(warning), "warning");
    }).then((unlisten) => unlisteners.push(unlisten));

    onSTTVocabularyDropped(() => noteVocabularyDropped()).then((unlisten) => unlisteners.push(unlisten));

    const captureStatus = createCaptureStatusHandler();
    onAudioCaptureStatus(captureStatus.handle).then((unlisten) => unlisteners.push(unlisten));
    onAudioCaptureStopped(captureStatus.reset).then((unlisten) => unlisteners.push(unlisten));
    unlisteners.push(captureStatus.reset);

    onStealthModeChanged((enabled) => {
      useConfigStore.getState().stealthModeApplied(enabled);
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<string>("tray_copy", (e) => {
      console.log("[App] Tray copy requested:", e.payload);
    }).then((unlisten) => unlisteners.push(unlisten));

    listen<string>("tray_open_meeting", (e) => {
      console.log("[App] Tray open meeting requested:", e.payload);
    }).then((unlisten) => unlisteners.push(unlisten));

    return () => unlisteners.stop();
  }, []);

  // Don't render until config is loaded from disk — prevents false wizard trigger
  if (!configLoaded) {
    const loadingBg = windowLabel === "overlay" ? "bg-transparent" : "bg-background";
    return (
      <div className={`flex h-screen w-screen items-center justify-center ${loadingBg}`}>
        {windowLabel !== "overlay" && (
          <div className="flex flex-col items-center gap-3">
            <div className="h-8 w-8 rounded-xl bg-primary/10 flex items-center justify-center">
              <div className="h-3 w-3 rounded-full bg-primary/40 animate-pulse" />
            </div>
            <div className="text-sm text-muted-foreground">{t("app.starting")}</div>
          </div>
        )}
      </div>
    );
  }

  // Determine which view to render
  const resolvedView: AppView = !firstRunCompleted ? "wizard" : currentView;
  const isOverlayWindow = windowLabel === "overlay";
  const isLauncherWindow = windowLabel === "launcher" || windowLabel === "";

  // Overlay Tauri window: always transparent, uses currentView directly (ignores firstRunCompleted)
  if (isOverlayWindow) {
    return (
      <div className="h-screen w-screen overflow-hidden bg-transparent text-foreground">
        <ErrorBoundary fallbackMessage={t("app.errorApp")}>
          {currentView === "overlay" && (
            <ErrorBoundary fallbackMessage={t("app.errorOverlay")}>
              {/* key on the meeting id → remounts overlay UI per meeting so local
                  state (open panels, tabs, layout mode) does not carry over */}
              <Quiet>
                <OverlayLayout key={activeMeetingId || "no-meeting"} />
              </Quiet>
            </ErrorBoundary>
          )}
          {(settingsOpen || currentView === "settings") && (
            <Quiet>
              <SettingsOverlay isModal={currentView === "overlay"} />
            </Quiet>
          )}
        </ErrorBoundary>
        <ActiveMeetingProvider isLauncherWindow={false} />
        <ToastContainer />
        {/* Settings -> About can open here too */}
        <Quiet>
          <UpdateDialog />
          {/* macOS + stealth only: resize the overlay without macOS's resize cursors */}
          <OverlayResizeHandles />
        </Quiet>
      </div>
    );
  }

  // The launcher window has no native title bar. LauncherView draws the bar with its own controls; the
  // first-run wizard and Settings get the plain one so the window can still be moved, minimized and closed.
  const needsTitleBar = windowLabel === "launcher" && (resolvedView === "wizard" || resolvedView === "settings");

  return (
    <div className={`h-screen w-screen overflow-hidden text-foreground ${needsTitleBar ? "flex flex-col " : ""}${resolvedView === "overlay" ? "bg-transparent" : "bg-background"}`}>
      {needsTitleBar && <TitleBar />}
      <div className={needsTitleBar ? "min-h-0 flex-1" : "h-full"}>
      <ErrorBoundary fallbackMessage={t("app.errorApp")}>
        {resolvedView === "overlay" && isDemoActive && (
          <ErrorBoundary fallbackMessage={t("app.errorOverlay")}>
            <Quiet>
              <OverlayLayout key={activeMeetingId || "no-meeting"} />
            </Quiet>
          </ErrorBoundary>
        )}
        {(resolvedView === "launcher" || (resolvedView === "overlay" && !isDemoActive)) && (
          <ErrorBoundary fallbackMessage={t("app.errorLauncher")}>
            <Quiet>
              <LauncherView />
            </Quiet>
          </ErrorBoundary>
        )}
        {resolvedView === "wizard" && (
          <ErrorBoundary fallbackMessage={t("app.errorWizard")}>
            <Quiet>
              <FirstRunWizard />
            </Quiet>
          </ErrorBoundary>
        )}
        {resolvedView === "settings" && (
          <ErrorBoundary fallbackMessage={t("app.errorSettings")}>
            <Quiet>
              <SettingsOverlay />
            </Quiet>
          </ErrorBoundary>
        )}
        {settingsOpen && resolvedView === "overlay" && (
          <Quiet>
            <SettingsOverlay isModal />
          </Quiet>
        )}
      </ErrorBoundary>
      </div>
      <ActiveMeetingProvider isLauncherWindow={isLauncherWindow} />
      <ToastContainer />
      <Quiet>
        <SelectionToolbar />
      </Quiet>
      {/* Call log panel is now integrated into the overlay flex layout above */}

      {/* One-time "update ready" notice (the footer pill stays) */}
      <UpdateReadyToast />
      {windowLabel === "launcher" && <RetentionNotice />}
      {windowLabel === "launcher" && (
        <NoticeStack>
          <StoreRecoveryNotice />
          <DatabaseDamageNotice />
        </NoticeStack>
      )}
      <Quiet>
        <UpdateDialog />

        {/* One-time "star NexQ" card after the fifth finished meeting (launcher only) */}
        {windowLabel === "launcher" && <StarPrompt />}

        {/* Demo mode: scenario picker modal + floating exit badge (loaded when asked for) */}
        {(pickerOpen || isDemoActive) && (
          <>
            <DemoPicker />
            <DemoBadge />
          </>
        )}
      </Quiet>
    </div>
  );
}

/**
 * Overlay UI shared by the overlay window and the launcher's demo mode. The AI call
 * log is a panel of the meeting window's dock now, not a sidebar next to it.
 */
function OverlayLayout() {
  return (
    <div className="h-full min-w-0 overflow-hidden">
      <OverlayView />
    </div>
  );
}

export default App;
