import { useLiveAgent } from "./liveAgent";
import { emit } from "@tauri-apps/api/event";
import { mockIPC, mockWindows, clearMocks } from "@tauri-apps/api/mocks";
import { watchAssistAreaEdits } from "./assistCapture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ipc")>()),
  cancelGeneration: vi.fn(() => Promise.resolve()),
  captureAssistSource: vi.fn(),
}));
vi.mock("./userAction", () => ({ runUserAction: vi.fn(() => Promise.resolve()) }));

import { decideTurnStep, makeWayForYou, runYourAction } from "./autoAnswer";
import { cancelGeneration, captureAssistSource } from "./ipc";
import { runUserAction } from "./userAction";
import { useQuestionStore, type AutoAnswerRef } from "../stores/questionStore";
import { useStreamStore } from "../stores/streamStore";
import { useConfigStore } from "../stores/configStore";
import { useSourcesStore } from "../stores/sourcesStore";
import { useAssistSourcesStore } from "../stores/assistSourcesStore";
import { useMeetingStore } from "../stores/meetingStore";
import type { AssistSources } from "./types";

const ref = (over: Partial<AutoAnswerRef> = {}): AutoAnswerRef => ({
  requestId: "r1",
  segmentId: "line",
  question: "What would you do?",
  early: true,
  done: Promise.resolve(),
  ...over,
});

describe("decideTurnStep", () => {
  it("answers a question on 'done' at once", () => {
    expect(decideTurnStep("end", "line", "What would you do?", null))
      .toEqual({ kind: "answer", question: "What would you do?", early: false, replaces: false });
  });

  it("answers early on 'probably done'", () => {
    expect(decideTurnStep("eager_end", "line", "What would you do?", null))
      .toEqual({ kind: "answer", question: "What would you do?", early: true, replaces: false });
  });

  it("does nothing for a line without a question", () => {
    expect(decideTurnStep("eager_end", "line", null, null)).toEqual({ kind: "none" });
    expect(decideTurnStep("end", "line", null, null)).toEqual({ kind: "none" });
    expect(decideTurnStep("resumed", "line", null, null)).toEqual({ kind: "none" });
  });

  it("withdraws the early answer when the speaker keeps talking", () => {
    expect(decideTurnStep("resumed", "line", "What would you do?", ref())).toEqual({ kind: "withdraw" });
  });

  it("keeps the early answer when the turn ends with the same question", () => {
    expect(decideTurnStep("end", "line", "What would you do?", ref())).toEqual({ kind: "confirm" });
  });

  it.each([
    ["Как это устроено в C++?", "Как это устроено в C#?"],
    ["What does x < y mean?", "What does x > y mean?"],
    ["Explain a_b", "Explain a b"],
  ])("keeps meaningful symbols in a revised technical question: %s", (first, corrected) => {
    expect(decideTurnStep("end", "line", corrected, ref({ question: first })))
      .toEqual({ kind: "answer", question: corrected, early: false, replaces: true });
  });

  it("treats the same words with other punctuation or case as the same question", () => {
    expect(decideTurnStep("end", "line", "What would you do?", ref({ question: "what would you do" })))
      .toEqual({ kind: "confirm" });
    expect(decideTurnStep("eager_end", "line", "What would you do?", ref({ question: "What would you do" })))
      .toEqual({ kind: "none" });
  });

  it("replaces the early answer when the turn ends with a different question", () => {
    expect(decideTurnStep("end", "line", "What would you do if the build broke?", ref()))
      .toEqual({ kind: "answer", question: "What would you do if the build broke?", early: false, replaces: true });
  });

  it("withdraws the early answer when the turn ends without a question", () => {
    expect(decideTurnStep("end", "line", null, ref())).toEqual({ kind: "withdraw" });
  });

  it("starts a new early answer when the question grows before the turn ends", () => {
    expect(decideTurnStep("eager_end", "line", "What would you do first?", ref()))
      .toEqual({ kind: "answer", question: "What would you do first?", early: true, replaces: true });
    expect(decideTurnStep("eager_end", "line", "What would you do?", ref())).toEqual({ kind: "none" });
  });

  it("never replaces an answer to a finished turn, nor one for another line", () => {
    const done = ref({ early: false });
    expect(decideTurnStep("end", "line", "And what next?", done))
      .toEqual({ kind: "answer", question: "And what next?", early: false, replaces: false });
    expect(decideTurnStep("resumed", "line", "And what", done)).toEqual({ kind: "none" });
    expect(decideTurnStep("end", "line", "What would you do?", done)).toEqual({ kind: "none" });
    expect(decideTurnStep("end", "other", "Who are you?", ref()))
      .toEqual({ kind: "answer", question: "Who are you?", early: false, replaces: false });
    expect(decideTurnStep("resumed", "other", "Who", ref())).toEqual({ kind: "none" });
  });
});

describe("an answer you ask for", () => {
  afterEach(() => {
    vi.mocked(cancelGeneration).mockReset().mockResolvedValue(true);
    vi.mocked(runUserAction).mockReset().mockImplementation(() => Promise.resolve());
    useStreamStore.getState().resetForMeeting();
    useQuestionStore.getState().clear();
  });

  it("stops a running automatic answer first, which isn't kept", async () => {
    const stream = useStreamStore.getState();
    stream.startStream("Assist", "m", "p", { requestId: "auto-1" });
    stream.appendToken("Half an ans");
    useQuestionStore.getState().setAutoAnswer(ref({ requestId: "auto-1", early: false }));
    // The backend's cancelled end event, as cancel_generation sends it.
    vi.mocked(cancelGeneration).mockImplementation(async () => {
      useStreamStore.getState().endStream(0, true);
      return true;
    });

    await makeWayForYou();
    expect(cancelGeneration).toHaveBeenCalledWith("auto-1");
    expect(useStreamStore.getState().responseHistory).toHaveLength(0);
    expect(useStreamStore.getState().isStreaming).toBe(false);
    expect(useQuestionStore.getState().autoAnswer).toBeNull();
  });

  it("leaves the question it stopped as a card to click, not marked answered", async () => {
    const question = { text: "What would you do?", confidence: 1, timestamp_ms: 1, source: "Them" as const };
    useQuestionStore.getState().beginAnswer(question, "line", "auto-1");
    useStreamStore.getState().startStream("Assist", "m", "p", { requestId: "auto-1" });
    useQuestionStore.getState().setAutoAnswer(ref({ requestId: "auto-1" }));
    vi.mocked(cancelGeneration).mockImplementation(async () => {
      useStreamStore.getState().endStream(0, true);
      return true;
    });

    await makeWayForYou();
    expect(useQuestionStore.getState().questions[0]).toMatchObject({ assisted: false, heldBack: true });
  });

  it("runs at once when nothing has to stop first", () => {
    void runYourAction("Recap");
    expect(runUserAction).toHaveBeenCalledWith("Recap", undefined, { request: expect.any(Object), sources: { library: true, tools: false } });
  });

  it("stops a running automatic answer, then runs yours", async () => {
    useStreamStore.getState().startStream("Assist", "m", "p", { requestId: "auto-1" });
    useQuestionStore.getState().setAutoAnswer(ref({ requestId: "auto-1" }));
    vi.mocked(cancelGeneration).mockImplementation(async () => {
      useStreamStore.getState().endStream(0, true);
      return true;
    });

    await runYourAction("WhatToSay");
    expect(cancelGeneration).toHaveBeenCalledWith("auto-1");
    expect(runUserAction).toHaveBeenCalledWith("WhatToSay", undefined, { request: expect.any(Object), sources: { library: true, tools: false } });
    expect(vi.mocked(cancelGeneration).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(runUserAction).mock.invocationCallOrder[0]);
  });

  it("settles with your answer, and passes on its refusal", async () => {
    vi.mocked(runUserAction).mockRejectedValue("Generation already in progress");
    await expect(runYourAction("Recap")).rejects.toBe("Generation already in progress");
  });

  it("leaves any other answer running", async () => {
    useStreamStore.getState().startStream("Assist", "m", "p", { requestId: "yours" });
    useQuestionStore.getState().setAutoAnswer(ref({ requestId: "auto-1" })); // already finished
    await makeWayForYou();
    expect(cancelGeneration).not.toHaveBeenCalled();
    expect(useStreamStore.getState().isRunning("yours")).toBe(true);
  });
});

describe("runYourAction and the Knowledge / Tools pills", () => {
  const providerBefore = useConfigStore.getState().llmProvider;
  const meeting = (id: string) => useMeetingStore.setState({ activeMeeting: { id } as never });

  beforeEach(() => {
    useStreamStore.getState().resetForMeeting();
    vi.mocked(runUserAction).mockImplementation(async (_, __, opts) => {
      // Complete the reserved capture just as the real request's terminal event would.
      if (opts?.request) useStreamStore.getState().clearPending(opts.request.id);
    });
  });

  function setUp(provider: string, toggles = { library: true, tools: false }, info: Partial<AssistSources> = {}) {
    useConfigStore.setState({ llmProvider: provider as never });
    useSourcesStore.setState({ toggles });
    useAssistSourcesStore.setState({
      pills: {},
      info: {
        m1: {
          workspace_id: "w1",
          documents: 1,
          notes: 0,
          folders: [{ label: "Vault", used: true }],
          servers: [{ label: "Mira", allowed_tools: 1, total_tools: 1, usable: true }],
          ...info,
        },
      },
    });
    meeting("m1");
  }

  afterEach(() => {
    useLiveAgent.setState({ access: null });
    useConfigStore.setState({ llmProvider: providerBefore });
    useSourcesStore.setState({ toggles: { library: true, tools: true } });
    useAssistSourcesStore.setState({ pills: {}, info: {} });
    useMeetingStore.getState().setActiveMeeting(null);
    vi.mocked(captureAssistSource).mockReset();
    vi.mocked(runUserAction).mockClear();
  });

  const window = { id: "a", app: "IDE", group: "g", title: "Source", minimized: false };
  const image = { media_type: "image/png", data: "AQ==" };

  it("each manual Assist keeps its question, transcript selection and knowledge alongside the fresh frame", async () => {
    setUp("codex_cli");
    useMeetingStore.setState({ assistSource: { kind: "window", window } });
    const next = { ...image, data: "Ag==" };
    vi.mocked(captureAssistSource).mockResolvedValueOnce([image]).mockResolvedValueOnce([next]);
    const about = { segmentIds: ["s1"], count: 1 };
    await runYourAction("Assist", "Detected?");
    await runYourAction("Assist", undefined, undefined, about);
    const sources = { library: true, tools: false };
    expect(runUserAction).toHaveBeenNthCalledWith(1, "Assist", "Detected?", { request: expect.any(Object), images: [image], sources });
    expect(runUserAction).toHaveBeenNthCalledWith(2, "Assist", undefined, { request: expect.any(Object), images: [next], sources, about });
  });

  it("uses the new crop, ignores stale edits and never sends a screenshot stopped during capture", async () => {
    setUp("codex_cli");
    mockWindows("overlay");
    mockIPC(() => null, { shouldMockEvents: true });
    const unlisten = await watchAssistAreaEdits();
    const monitor = { left: -1440, top: 10, right: 0, bottom: 2570 };
    const previous = { monitor, display: "d2", crop: { left: 40, top: 90, right: 810, bottom: 690 } };
    const area = { ...previous, crop: { left: 120, top: 135, right: 920, bottom: 840 } };
    const change = { meetingId: "m1", previous, area };
    const selected = { kind: "area" as const, area: previous };
    try {
      useMeetingStore.setState({ assistSource: selected });
      await emit("assist_area_changed", { ...change, meetingId: "ended" });
      expect(useMeetingStore.getState().assistSource).toBe(selected);
      await emit("assist_area_changed", change);
      await emit("assist_area_changed", { ...change, area: null });
      expect(useMeetingStore.getState().assistSource).toEqual({ kind: "area", area });
      expect(captureAssistSource).not.toHaveBeenCalled();
      vi.mocked(captureAssistSource).mockResolvedValueOnce([image]);
      await runYourAction("Assist", "First");
      expect(captureAssistSource).toHaveBeenCalledWith({ kind: "area", area });
      vi.mocked(captureAssistSource).mockImplementationOnce(async () => {
        await emit("assist_area_changed", { meetingId: "m1", previous: area, area: null });
        return [image];
      });
      await expect(runYourAction("Assist", "Second")).rejects.toThrow();
      expect(runUserAction).toHaveBeenCalledTimes(1);
      expect(useMeetingStore.getState().assistSource).toBeNull();
      await runYourAction("Assist", "Third");
      expect(captureAssistSource).toHaveBeenCalledTimes(2);
      expect(runUserAction).toHaveBeenLastCalledWith("Assist", "Third", { request: expect.any(Object), sources: { library: true, tools: false } });
    } finally {
      unlisten();
      clearMocks();
    }
  });

  it("checks the actual agent model before taking a frame and routes it to the same agent", async () => {
    setUp("codex_cli");
    const { cliAgentConfigs, cliAgentModels } = useConfigStore.getState();
    const model = (value: string, takes_images: boolean) => ({
      value, resolved_model: value, display_name: value, description: "", supports_effort: false, effort_levels: [], takes_images,
    });
    const request = { meetingId: "m1", provider: "codex_cli", mode: "autonomous", permission: "ask", folder: null } as const;
    useLiveAgent.setState({ access: { request, voice: false } });
    useMeetingStore.setState({ assistSource: { kind: "window", window } });
    try {
      useConfigStore.setState({
        cliAgentConfigs: { ...cliAgentConfigs, codex_cli: { ...cliAgentConfigs.codex_cli, fast_model: "fast", deep_model: "deep" } },
        cliAgentModels: { ...cliAgentModels, codex_cli: [model("fast", true), model("deep", false)] },
      });
      await expect(runYourAction("Assist")).rejects.toThrow();
      expect(captureAssistSource).not.toHaveBeenCalled();
      useConfigStore.setState({
        cliAgentModels: { ...cliAgentModels, codex_cli: [model("fast", false), model("deep", true)] },
      });
      vi.mocked(captureAssistSource).mockResolvedValueOnce([image]);
      await runYourAction("Assist", "Check this code");
      expect(runUserAction).toHaveBeenCalledWith("Assist", "Check this code", expect.objectContaining({
        request: expect.objectContaining({ agent: request }), images: [image],
      }));
      await runYourAction("AskQuestion", "Manual", [image]);
      expect(captureAssistSource).toHaveBeenCalledTimes(1);
      expect(runUserAction).toHaveBeenCalledWith("AskQuestion", "Manual", expect.objectContaining({
        request: expect.objectContaining({ agent: request }), images: [image],
      }));
    } finally {
      useConfigStore.setState({ cliAgentConfigs, cliAgentModels });
    }
  });

  it("discards a frame when changing permissions mid-capture", async () => {
    setUp("codex_cli");
    const request = { meetingId: "m1", provider: "codex_cli", mode: "assistant", permission: "ask", folder: null } as const;
    useLiveAgent.setState({ access: { request, voice: false } });
    useMeetingStore.setState({ assistSource: { kind: "window", window } });
    vi.mocked(captureAssistSource).mockImplementationOnce(async () => {
      useLiveAgent.setState({ access: { request: { ...request, permission: "full" }, voice: false } });
      return [image];
    });
    await expect(runYourAction("Assist")).rejects.toThrow(/Nothing sent/);
    expect(runUserAction).not.toHaveBeenCalled();
  });

  it("never substitutes text-only or a partial application when capture fails", async () => {
    setUp("codex_cli");
    useMeetingStore.setState({ assistSource: { kind: "application", windows: [window, { ...window, id: "b" }] } });
    vi.mocked(captureAssistSource).mockRejectedValueOnce(new Error("closed")).mockResolvedValueOnce([image]);
    await expect(runYourAction("Assist")).rejects.toThrow(/Nothing sent/);
    await expect(runYourAction("Assist")).rejects.toThrow(/Nothing sent/);
    expect(captureAssistSource).toHaveBeenCalledTimes(2);
    expect(runUserAction).not.toHaveBeenCalled();
  });

  it.each(["meeting", "target", "provider"])("drops a capture when the %s changes", async (change) => {
    setUp("codex_cli");
    useMeetingStore.setState({ assistSource: { kind: "window", window } });
    vi.mocked(captureAssistSource).mockImplementationOnce(async () => {
      if (change === "meeting") useMeetingStore.getState().setActiveMeeting({ id: "other" } as never);
      if (change === "target") useMeetingStore.setState({ assistSource: null });
      if (change === "provider") useConfigStore.setState({ llmProvider: "claude_cli" });
      return [image];
    });
    const request = runYourAction("Assist");
    await expect(request).rejects.toThrow(/Nothing sent/);
    expect(captureAssistSource).toHaveBeenCalledTimes(1);
    expect(runUserAction).not.toHaveBeenCalled();
    if (change === "meeting") expect(useMeetingStore.getState().assistSource).toBeNull();
  });

  it("checks the provider before capture and leaves Ask and other actions alone", async () => {
    setUp("openai");
    useMeetingStore.setState({ assistSource: { kind: "window", window } });
    await expect(runYourAction("Assist")).rejects.toThrow(/Images work/);
    expect(runUserAction).not.toHaveBeenCalled();
    useConfigStore.setState({ llmProvider: "codex_cli" });
    await runYourAction("AskQuestion", "Typed", [image]);
    await runYourAction("Recap");
    expect(captureAssistSource).not.toHaveBeenCalled();
    expect(runUserAction).toHaveBeenCalledWith("AskQuestion", "Typed", expect.objectContaining({ images: [image] }));
    expect(runUserAction).toHaveBeenCalledTimes(2);
  });

  it("an action button sends the pills as the meeting has them", async () => {
    setUp("claude_cli");
    await runYourAction("Assist");
    expect(runUserAction).toHaveBeenCalledWith("Assist", undefined, { request: expect.any(Object), sources: { library: true, tools: false } });
  });

  it("Tools on with no server behind it in this workspace is sent as off", async () => {
    setUp("claude_cli", { library: true, tools: true }, { servers: [] });
    await runYourAction("WhatToSay");
    expect(runUserAction).toHaveBeenCalledWith("WhatToSay", undefined, { request: expect.any(Object), sources: { library: true, tools: false } });
  });

  it("an API provider still sends Knowledge (it works everywhere) and never Tools", async () => {
    setUp("openai", { library: true, tools: true });
    await runYourAction("Assist", "q");
    expect(runUserAction).toHaveBeenCalledWith("Assist", "q", { request: expect.any(Object), sources: { library: true, tools: false } });
  });

  it("each meeting has its own pills", async () => {
    setUp("claude_cli", { library: true, tools: true });
    useAssistSourcesStore.getState().setPill("m1", "library", false);
    await runYourAction("Assist");
    expect(runUserAction).toHaveBeenLastCalledWith("Assist", undefined, { request: expect.any(Object), sources: { library: false, tools: true } });
    meeting("m2");
    await runYourAction("Assist");
    expect(runUserAction).toHaveBeenLastCalledWith("Assist", undefined, { request: expect.any(Object), sources: { library: true, tools: true } });
  });

  it("a pill flipped after the click applies to the next answer only", async () => {
    setUp("claude_cli");
    useStreamStore.getState().startStream("Assist", "m", "p", { requestId: "auto-1" });
    useQuestionStore.getState().setAutoAnswer(ref({ requestId: "auto-1" }));
    vi.mocked(cancelGeneration).mockImplementation(async () => {
      // The pill is flipped while your request waits for the automatic answer to stop.
      useAssistSourcesStore.getState().setPill("m1", "library", false);
      useStreamStore.getState().endStream(0, true);
      return true;
    });
    await runYourAction("Assist");
    expect(runUserAction).toHaveBeenCalledWith("Assist", undefined, { request: expect.any(Object), sources: { library: true, tools: false } });
  });

});
