import { act, cleanup, render, screen } from "@testing-library/react";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Windows talk over Tauri events, and there is no other window here: keep the
// handlers so a test can deliver what the launcher sends.
type Listener = (event: { payload: unknown }) => unknown;
const listeners = vi.hoisted(() => new Map<string, Listener>());
const subscriptions = vi.hoisted(() => new Map<string, Set<Listener>>());

async function deliver(name: string, payload: unknown) {
  for (const receive of [...(subscriptions.get(name) ?? [])]) await receive({ payload });
}
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: (name: string, handler: (event: { payload: unknown }) => unknown) => {
    listeners.set(name, handler);
    const group = subscriptions.get(name) ?? new Set<Listener>();
    subscriptions.set(name, group);
    group.add(handler);
    return Promise.resolve(() => { group.delete(handler); });
  },
  emit: () => Promise.resolve(),
}));

// Which window the overlay asks to show is what the start-up ordering decides.
const windowCalls = vi.hoisted(() => ({
  showLauncherWindow: vi.fn(() => Promise.resolve()),
  showOverlayWindow: vi.fn(() => Promise.resolve()),
}));
vi.mock("./lib/windows", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/windows")>()),
  ...windowCalls,
}));

import App from "./App";
import { useStreamStore } from "./stores/streamStore";
import { useMeetingStore } from "./stores/meetingStore";
import { useScenarioStore } from "./stores/scenarioStore";
import { useAIActionsStore } from "./stores/aiActionsStore";
import { useToastStore } from "./stores/toastStore";
import * as ipc from "./lib/ipc";
import * as scoped from "./stores/resetMeeting";
import { deferred } from "./test/deferred";
import { useTranscriptStore } from "./stores/transcriptStore";
import { useConfigStore } from "./stores/configStore";
import type { AIScenario, AudioCaptureStatus, Meeting } from "./lib/types";

/** config.json, which both windows read and the launcher writes. */
let liveMeetingId = "meeting-1";
let savedConfig: Record<string, unknown> = {};

const defaultAIConfigs = useAIActionsStore.getState().configs;
const realLoadScenarioConfig = useScenarioStore.getState().loadScenarioConfig;

const OVERLAY_VIEW_LOAD_MS = 4_000;

async function launchOverlayOn(activeScenarioId: AIScenario) {
  savedConfig = { firstRunCompleted: true, defaultScenarioId: activeScenarioId };
  render(<App />);
  await vi.waitFor(() => {
    expect(useScenarioStore.getState().activeScenarioId).toBe(activeScenarioId);
    expect(listeners.has("nexq:meeting_started")).toBe(true);
  });
}

async function launcherStartsMeeting(aiScenario: AIScenario) {
  await act(async () => {
    await listeners.get("nexq:meeting_started")?.({
      payload: { meeting: { id: "meeting-1", title: "Standup" }, audioMode: "online", aiScenario },
    });
  });
}

beforeAll(() => {
  mockWindows("overlay");
  mockIPC((cmd, args) => {
    if (cmd === "plugin:store|load") return 1;
    if (cmd === "plugin:store|get") {
      const { key } = args as { key: string };
      return key in savedConfig ? [savedConfig[key], true] : [null, false];
    }
    if (cmd === "get_live_meeting_id") return liveMeetingId;
    if (cmd === "list_meetings") return "[]"; // Sent as a JSON string, like the two below
    if (cmd === "get_rag_status" || cmd === "get_token_budget") return "null";
    return [];
  }, { shouldMockEvents: true });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Element.prototype.scrollTo = () => {};
});

afterEach(() => {
  liveMeetingId = "meeting-1";
  windowCalls.showLauncherWindow.mockClear();
  windowCalls.showOverlayWindow.mockClear();
  cleanup();
  listeners.clear();
  subscriptions.clear();
  useMeetingStore.getState().stopTimer();
  useMeetingStore.setState({ activeMeeting: null, currentView: "launcher", isRecording: false });
  useScenarioStore.setState({
    activeScenarioId: "team_meeting",
    customScenarios: [],
    scenarioOverrides: {},
    loadScenarioConfig: realLoadScenarioConfig,
  });
  useAIActionsStore.setState({ configs: defaultAIConfigs });
});

describe("scenarios saved by another window", () => {
  it("show up in this window", async () => {
    await launchOverlayOn("lecture");
    const { emit } = await vi.importActual<typeof import("@tauri-apps/api/event")>("@tauri-apps/api/event");
    await vi.waitFor(async () => {
      await emit("store://change", {
        resourceId: 1,
        key: "customScenarios",
        value: [{ id: "custom_1", name: "Board review", is_custom: true }],
        exists: true,
      });
      expect(useScenarioStore.getState().resolveScenario("custom_1")).toBe("custom_1");
    });
  });
});

describe("AI settings saved by another window", () => {
  it("loads the saved Assist speed at startup and tracks changes from Settings", async () => {
    savedConfig = { firstRunCompleted: true, codexFastAssist: true };
    render(<App />);
    await vi.waitFor(() => expect(useConfigStore.getState().codexFastAssist).toBe(true));
    const { emit } = await vi.importActual<typeof import("@tauri-apps/api/event")>("@tauri-apps/api/event");
    await vi.waitFor(async () => {
      await emit("store://change", { resourceId: 1, key: "codexFastAssist", value: false, exists: true });
      expect(useConfigStore.getState().codexFastAssist).toBe(false);
    });
  });

  it("Auto-Answer switched on in the launcher's Settings reaches the overlay", async () => {
    await launchOverlayOn("team_meeting");
    expect(useAIActionsStore.getState().configs.globalDefaults.autoTrigger).toBe(false);
    const { emit } = await vi.importActual<typeof import("@tauri-apps/api/event")>("@tauri-apps/api/event");
    await vi.waitFor(async () => {
      await emit("store://change", {
        resourceId: 1,
        key: "ai_action_configs",
        value: { actions: {}, globalDefaults: { autoTrigger: true } },
        exists: true,
      });
      expect(useAIActionsStore.getState().configs.globalDefaults.autoTrigger).toBe(true);
    });
    // Settings saved before a newer one existed still get its default.
    expect(useAIActionsStore.getState().configs.actions.Assist).toBeTruthy();
    expect(useAIActionsStore.getState().configs.globalDefaults.questionDetection).toBe(true);
  });
});

describe("the overlay's scenario chip", () => {
  it("shows the meeting's scenario, not the one loaded at launch", async () => {
    await launchOverlayOn("lecture");
    await launcherStartsMeeting("interview");
    // The meeting view is loaded on first use, which can take over a second on a busy CI machine.
    // The live agent button also says "Interview" regardless of the scenario.
    expect(await screen.findByText((text, node) => text === "Interview" && !node?.closest("button"),
      {}, { timeout: OVERLAY_VIEW_LOAD_MS })).toBeTruthy();
    expect(screen.queryByText("Lecture")).toBeNull();
  });

  it("shows a custom scenario the launcher saved after launch", async () => {
    await launchOverlayOn("lecture");
    savedConfig.customScenarios = [{ id: "custom_1", name: "Board review", is_custom: true }];
    await launcherStartsMeeting("custom_1");
    expect(await screen.findByText("Board review", {}, { timeout: OVERLAY_VIEW_LOAD_MS })).toBeTruthy();
  });
});

describe("the overlay window when a meeting starts in the launcher", () => {
  const meetingStarted = {
    payload: { meeting: { id: "meeting-1", title: "Standup" }, audioMode: "online", aiScenario: "team_meeting" },
  };
  const showRequest = { payload: { meetingId: "meeting-1" } };

  it("a superseded window activation and a duplicate cannot replace the newer meeting's state", async () => {
    await launchOverlayOn("team_meeting");
    let finishFirst!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const slow = new Promise<void>(resolve => { finishFirst = resolve; });
    useScenarioStore.setState({ loadScenarioConfig: () => { entered(); return slow; } });
    const start = listeners.get("nexq:meeting_started")!;
    await act(async () => {
      const old = start(meetingStarted);
      await waiting;
      useScenarioStore.setState({ loadScenarioConfig: realLoadScenarioConfig });
      liveMeetingId = "next";
      const next = { payload: { ...meetingStarted.payload, meeting: { id: "next", title: "Next" } } };
      await start(next);
      useStreamStore.getState().setPending("AskQuestion", "next-job");
      finishFirst();
      await old;
      await start(meetingStarted);
      await start(next);
    });
    expect(useMeetingStore.getState().activeMeeting?.id).toBe("next");
    expect(useStreamStore.getState().pendingRequestId).toBe("next-job");
  });

  it("shows the overlay when the show request lands while the meeting is still being set up", async () => {
    await launchOverlayOn("team_meeting");
    // The scenario read in the meeting-start handler is slow.
    let finishScenarioRead!: () => void;
    useScenarioStore.setState({
      loadScenarioConfig: () => new Promise<void>((resolve) => { finishScenarioRead = resolve; }),
    });
    windowCalls.showLauncherWindow.mockClear();

    await act(async () => {
      const started = listeners.get("nexq:meeting_started")?.(meetingStarted);
      const shown = listeners.get("nexq:show_meeting_overlay")?.(showRequest);
      await vi.waitFor(() => expect(finishScenarioRead).toBeTypeOf("function"));
      finishScenarioRead();
      await Promise.all([started, shown]);
    });

    expect(useMeetingStore.getState().activeMeeting?.id).toBe("meeting-1");
    expect(windowCalls.showOverlayWindow).toHaveBeenCalledTimes(1);
    expect(windowCalls.showLauncherWindow).not.toHaveBeenCalled();
  });

  it("keeps the Active Scenario of Settings: the meeting's own scenario is the meeting's, not the pick", async () => {
    await launchOverlayOn("lecture");
    await launcherStartsMeeting("interview");
    expect(useMeetingStore.getState().aiScenario).toBe("interview");
    expect(useScenarioStore.getState().activeScenarioId).toBe("lecture");
  });

  it("takes the scenario's name from the start, for a chip that outlives a deleted scenario", async () => {
    await launchOverlayOn("team_meeting");
    await act(async () => {
      await listeners.get("nexq:meeting_started")?.({
        payload: { meeting: { id: "meeting-1", title: "Standup" }, audioMode: "online", aiScenario: "custom_1", aiScenarioName: "Board review" },
      });
    });
    expect(useMeetingStore.getState().aiScenarioName).toBe("Board review");
  });

  it("shows the overlay when the show request lands before the meeting event", async () => {
    await launchOverlayOn("team_meeting");
    windowCalls.showLauncherWindow.mockClear();

    await act(async () => {
      const shown = listeners.get("nexq:show_meeting_overlay")?.(showRequest);
      await listeners.get("nexq:meeting_started")?.(meetingStarted);
      await shown;
    });

    expect(windowCalls.showOverlayWindow).toHaveBeenCalledTimes(1);
    expect(windowCalls.showLauncherWindow).not.toHaveBeenCalled();
  });

  it("still shows the launcher when asked for the overlay with no meeting running", async () => {
    await launchOverlayOn("team_meeting");
    windowCalls.showLauncherWindow.mockClear();

    await act(async () => {
      await listeners.get("nexq:show_meeting_overlay")?.({ payload: {} });
      await listeners.get("tray_show_overlay")?.({ payload: null });
    });

    expect(windowCalls.showLauncherWindow).toHaveBeenCalledTimes(2);
    expect(windowCalls.showOverlayWindow).not.toHaveBeenCalled();
  });
});

describe("a capture side reconnecting mid-meeting", () => {
  it("toasts a switch to another device and a lost side, nothing while reconnecting", async () => {
    await launchOverlayOn("team_meeting");
    useToastStore.setState({ toasts: [] });
    const deliver = (payload: AudioCaptureStatus) =>
      act(async () => {
        await listeners.get("audio_capture_status")?.({ payload });
      });

    await deliver({ side: "you", state: "recovering", device: "Headset", message: "" });
    await deliver({ side: "you", state: "recovered", device: "Headset", message: "" });
    expect(useToastStore.getState().toasts).toEqual([]);

    const switched = "Your microphone disconnected. Using Microphone (Realtek) for now.";
    await deliver({ side: "you", state: "recovered", device: "Microphone (Realtek)", message: switched });
    const lost =
      "The speakers or headphones you hear the call on disconnected. NexQ reconnects them when they're back, or pick another device in Audio & Devices.";
    await deliver({ side: "them", state: "lost", device: "Speakers", message: lost });
    expect(useToastStore.getState().toasts.map((t) => [t.message, t.type])).toEqual([
      [switched, "info"],
      [lost, "warning"],
    ]);

    // Capture stopping (End, or a device change restarting it) takes the lost toast down.
    await act(async () => {
      await listeners.get("audio_capture_stopped")?.({ payload: null });
    });
    const leaving = (message: string) => useToastStore.getState().toasts.find((t) => t.message === message)?.leaving;
    expect(leaving(lost)).toBe(true);
    expect(leaving(switched)).toBe(true);
  });
});

describe("meeting ownership across windows", () => {
  function start(id: string) {
    return listeners.get("nexq:meeting_started")!({
      payload: { meeting: { id, title: id }, audioMode: "online", aiScenario: "team_meeting" },
    });
  }

  it("receives the first paragraph while the overlay is loading, without depending on a later flush", async () => {
    await launchOverlayOn("team_meeting");
    const loading = deferred();
    const loaded = deferred();
    useScenarioStore.setState({ loadScenarioConfig: () => { loading.resolve(); return loaded.promise; } });
    const line = (id: string, time: number) => deliver("transcript_final", {
      meeting_id: "meeting-1", capture_id: 82,
      segment: { id, text: id, speaker: "User", timestamp_ms: time, confidence: 1, is_final: true },
    });
    const rows = () => useTranscriptStore.getState().segments.map(s => s.text);
    try {
      await act(async () => {
        const init = start("meeting-1");
        await loading.promise;
        await line("first", 1530);
        loaded.resolve();
        await init;
      });
      expect.soft(rows()).toEqual(["first"]);
      await act(() => line("another", 99990));
      expect.soft(rows()).toEqual(["first", "another"]);
      await act(() => line("first", 1530));
      expect(rows()).toEqual(["first", "another"]);
    } finally {
      loaded.resolve();
      useTranscriptStore.getState().clearSegments();
    }
  });

  it.each(["stale snapshot", "fresh snapshot", "after B is ready"])(
    "a delayed identity check for A cannot supersede B (%s)", async order => {
      await launchOverlayOn("team_meeting");
      const checkA = deferred<string>();
      const loadingB = deferred();
      const loadedB = deferred();
      const live = vi.spyOn(ipc, "getLiveMeetingId").mockReturnValueOnce(checkA.promise).mockImplementation(async () => liveMeetingId);
      const load = vi.fn(async () => {}).mockImplementationOnce(() => { loadingB.resolve(); return loadedB.promise; });
      useScenarioStore.setState({ loadScenarioConfig: load });
      try {
        await act(async () => {
          liveMeetingId = "A";
          const a = start("A");
          expect(live).toHaveBeenCalledOnce();
          liveMeetingId = "B";
          const b = start("B");
          await loadingB.promise;
          if (order === "after B is ready") {
            loadedB.resolve();
            await b;
          }
          checkA.resolve(order === "fresh snapshot" ? "B" : "A");
          await a;
          loadedB.resolve();
          await b;
        });
        expect(useMeetingStore.getState().activeMeeting?.id).toBe("B");
      } finally {
        checkA.resolve("A");
        loadedB.resolve();
        live.mockRestore();
      }
    },
  );

  it("rejects late window events and anonymous changes in the launcher of B", async () => {
    mockWindows("launcher");
    const capture = vi.spyOn(ipc, "startCapturePerParty").mockResolvedValue(undefined);
    const previous = useConfigStore.getState().meetingAudioConfig;
    try {
      savedConfig = { firstRunCompleted: true, defaultScenarioId: "team_meeting" };
      render(<App />);
      await vi.waitFor(() => {
        expect(listeners.has("nexq:overlay_meeting_ready")).toBe(true);
        expect(listeners.has("nexq:meeting_ended")).toBe(true);
        expect(useConfigStore.getState()._loaded).toBe(true);
      });
      await act(async () => {
        useConfigStore.setState({ meetingAudioConfig: {
          you: { role: "You", device_id: "default", is_input_device: true, stt_provider: "deepgram" },
          them: { role: "Them", device_id: "default", is_input_device: false, stt_provider: "deepgram" },
          recording_enabled: true, preset_name: null,
        } });
        liveMeetingId = "B";
        useMeetingStore.setState({
          activeMeeting: { id: "B", title: "B" } as Meeting, currentView: "overlay",
          audioMode: "in_person", roomMic: "room-B", isRecording: true, overlayMeetingId: "B",
        });
      });
      vi.useFakeTimers();
      await act(async () => {
        await deliver("nexq:overlay_meeting_ready", { meetingId: "A" });
        await deliver("nexq:room_mic", "anonymous");
        await deliver("nexq:room_mic", { meetingId: "A", deviceId: "room-A" });
      });
      await act(() => vi.advanceTimersByTimeAsync(430));
      vi.useRealTimers();
      expect.soft(useMeetingStore.getState().overlayMeetingId).toBe("B");
      expect.soft(useMeetingStore.getState().roomMic).toBe("room-B");
      expect.soft(capture).not.toHaveBeenCalled();
      for (const payload of [{ window: "overlay", meetingId: "A" }, { window: "overlay", everyWindow: true }]) {
        await act(() => deliver("nexq:meeting_ended", payload));
        expect.soft(useMeetingStore.getState().activeMeeting?.id).toBe("B");
      }
    } finally {
      vi.useRealTimers();
      cleanup();
      useConfigStore.setState({ meetingAudioConfig: previous });
      useMeetingStore.setState({ audioMode: "online", roomMic: null, overlayMeetingId: null });
      capture.mockRestore();
      mockWindows("overlay");
    }
  });
});

describe("activation boundaries", () => {
  it("late AI readiness and idle acknowledgements cannot clear another meeting's notice", async () => {
    await launchOverlayOn("team_meeting");
    await launcherStartsMeeting("interview");
    const { MEETING_AI_CHECK_KEY } = await import("./lib/meetingAiCheck");
    const hasWarning = () => useToastStore.getState().toasts.some(t => t.key === MEETING_AI_CHECK_KEY && !t.leaving);
    await act(() => deliver("nexq:meeting_ai_check", { meetingId: liveMeetingId, status: "failed", reason: "offline" }));
    expect(hasWarning()).toBe(true);
    await act(() => deliver("nexq:meeting_ai_check", { meetingId: "old", status: "ready" }));
    expect.soft(hasWarning()).toBe(true);
    await act(() => deliver("nexq:meeting_ended", { window: "overlay", idleFor: liveMeetingId, everyWindow: true }));
    await act(() => deliver("nexq:meeting_ended", { window: "launcher", meetingId: "old" }));
    expect(hasWarning()).toBe(true);
    await act(() => deliver("nexq:meeting_ai_check", { meetingId: liveMeetingId, status: "ready" }));
    expect(hasWarning()).toBe(false);
  });

  it("keeps early speech in order without importing a foreign speaker or a retired generation", async () => {
    await launchOverlayOn("team_meeting");
    const speech = (meeting_id: string, capture_id: number, id: string, final = true) =>
      deliver(final ? "transcript_final" : "transcript_update", {
        meeting_id, capture_id, segment: {
          id, text: final ? id : "partial", is_final: final, speaker: "User", timestamp_ms: capture_id, confidence: 1,
        },
      });
    await act(async () => {
      useTranscriptStore.getState().clearSegments();
      await speech("other", 500, "foreign");
      await speech(liveMeetingId, 81, "one", false);
      await speech(liveMeetingId, 81, "one");
      await speech(liveMeetingId, 82, "two");
      await speech(liveMeetingId, 81, "retired");
      expect(useTranscriptStore.getState().segments).toHaveLength(0);
    });
    await launcherStartsMeeting("interview");
    await act(() => speech(liveMeetingId, 81, "also retired"));
    expect(useTranscriptStore.getState().segments.map(s => s.text)).toEqual(["one", "two"]);
    expect(useMeetingStore.getState().speechCapture?.generation).toBe(82);
  });

  it("a scoped tray stop before overlay activation retires that pending start before native drain", async () => {
    await launchOverlayOn("team_meeting");
    const reset = scoped.resetMeetingScopedStores;
    const during = vi.spyOn(scoped, "resetMeetingScopedStores").mockImplementationOnce(async check => {
      const result = await reset(check);
      await deliver("tray_stop_meeting", { meetingId: liveMeetingId });
      return result;
    });
    try {
      await launcherStartsMeeting("interview");
      expect(during).toHaveBeenCalledOnce();
      expect(useMeetingStore.getState().activeMeeting).toBeNull();
      expect(useMeetingStore.getState().isRecording).toBe(false);
    } finally {
      during.mockRestore();
    }
  });

  it("does not publish a closed meeting if it stopped while loading the scoped stores", async () => {
    await launchOverlayOn("team_meeting");
    const reset = scoped.resetMeetingScopedStores;
    const during = vi.spyOn(scoped, "resetMeetingScopedStores").mockImplementationOnce(async check => {
      const result = await reset(check);
      await deliver("nexq:meeting_closing", { meetingId: liveMeetingId });
      liveMeetingId = "";
      return result;
    });
    try {
      await launcherStartsMeeting("interview");
      expect(during).toHaveBeenCalledOnce();
      expect(useMeetingStore.getState().activeMeeting).toBeNull();
      expect(useMeetingStore.getState().isRecording).toBe(false);
    } finally {
      during.mockRestore();
    }
  });
});
