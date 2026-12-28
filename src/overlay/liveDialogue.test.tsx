
import { emit as fireNative } from "@tauri-apps/api/event";
import * as ipc from "../lib/ipc";
import { deferred } from "../test/deferred";
import { useCallLogStore } from "../stores/callLogStore";
import { useCallLogCapture } from "../hooks/useCallLogCapture";
import { useTranscript } from "../hooks/useTranscript";
import { useStreamBuffer } from "../hooks/useStreamBuffer";
import { useAIActionsStore } from "../stores/aiActionsStore";
import { QuestionDetector } from "./QuestionDetector";
import { useTranscriptStore } from "../stores/transcriptStore";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { describe, afterEach, beforeEach, expect, it, vi } from "vitest";
import { autoAnswerRunning, inTurn, runYourAction, stopActiveAction, stopAutoAnswer } from "../lib/autoAnswer";
import { ASK_TOGGLE_EVENT } from "../lib/hotkeys";
import { deliverScreenshot } from "../lib/screenCapture";
import { useAssistSourcesStore } from "../stores/assistSourcesStore";
import { useQuestionStore } from "../stores/questionStore";
import { beginLiveRequest, selectLiveHistory } from "../lib/liveRequest";
import { sendAsk } from "./sendAsk";
import { runUserAction } from "../lib/userAction";
import { useLiveAgent } from "../lib/liveAgent";
import type { IntelligenceMode, LiveDialogue, Meeting } from "../lib/types";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { useStreamStore } from "../stores/streamStore";
import { AIResponsePanel } from "./AIResponsePanel";
import { ModeButtons } from "./ModeButtons";

const frame = { media_type: "image/png", data: "AQ==" };
const changed = { media_type: "image/png", data: "Ag==" };
const capture = vi.fn<() => typeof frame[] | Promise<typeof frame[]>>(() => [frame]);
const cancellations: string[] = [];
const sent: { customQuestion?: string; transcriptSegments: string; scope?: { since_ms: number | null }; mode: IntelligenceMode; requestId: string; agent?: { mode: string }; dialogue?: LiveDialogue; images?: typeof frame[] }[] = [];
const stream = useStreamStore.getState;
const oldProvider = useConfigStore.getState().llmProvider;

beforeEach(() => {
  mockWindows("overlay");
  mockIPC((cmd, args) => {
    if (cmd === "get_agent_sessions" || cmd === "list_assist_windows" || cmd === "list_assist_screens") return [];
    if (cmd === "capture_assist_source") return capture();
    if (cmd === "cancel_generation") {
      cancellations.push((args as { requestId: string }).requestId);
      return true;
    }
    if (cmd === "generate_assist") sent.push(args as typeof sent[number]);
  }, { shouldMockEvents: true });
  useMeetingStore.getState().setActiveMeeting({ id: "m1" } as Meeting);
  useConfigStore.setState({ llmProvider: "codex_cli" });
  useLiveAgent.setState({ access: { voice: false, request: {
    provider: "codex_cli", meetingId: "m1", mode: "assistant", permission: "inherit", folder: null,
  } } });
  stream().resetForMeeting();
});

afterEach(() => {
  cleanup();
  useQuestionStore.getState().clear();
  vi.unstubAllGlobals();
  stream().resetForMeeting();
  useLiveAgent.setState({ access: null });
  useMeetingStore.getState().setActiveMeeting(null);
  useConfigStore.setState({ llmProvider: oldProvider });
  capture.mockReset();
  sent.length = 0;
  cancellations.length = 0;
  useMeetingStore.setState({ speechCapture: null });
  clearMocks();
});

function finish(text: string) {
  const { mode, requestId } = sent[sent.length - 1];
  stream().startStream(mode, "model", "Codex", { requestId });
  stream().appendToken(text);
  stream().endStream(20);
}

it("a selected derivative resumes its own branch and image at the same depth as Current", async () => {
  await runYourAction("AskQuestion", "A?", [frame]);
  finish("original A");
  await runYourAction("Shorten");
  finish("short A");
  const id = stream().currentId!;
  const current = selectLiveHistory("AskQuestion");
  await runYourAction("AskQuestion", "B?", [changed]);
  finish("other answer");
  stream().setResponseTab(`resp-${id}`);
  await runYourAction("AskQuestion", "What else is here?");
  expect(sent[3].dialogue?.turns).toEqual(current.turns);
  expect(current.turns.map(t => t.answer)).toEqual(["short A", "original A"]);
  expect(sent[3].images).toEqual([frame]);
});

it("shortens the open Assist screenshot answer, not a newer answer or a fresh capture", async () => {
  useMeetingStore.setState({ assistSource: {
    kind: "window", window: { id: "1", title: "Code", app: "IDE", group: "g", minimized: false },
  } });
  await runYourAction("Assist", "How does this work?");
  expect(sent[0]).toMatchObject({ images: [frame], agent: { mode: "assistant" } });
  finish("The variant stores one value.");
  useMeetingStore.setState({ assistSource: null });
  await runYourAction("AskQuestion", "Something else?", [changed]);
  expect(sent[1].dialogue?.turns[0].answer).toBe("The variant stores one value.");
  finish("A different topic.");
  render(<><ModeButtons /><AIResponsePanel /></>);
  fireEvent.click(within(screen.getByRole("tablist")).getByRole("tab", { name: /Assist/ }));
  expect(screen.getByText("The variant stores one value.")).toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Short/ })); });
  expect(sent[2]).toMatchObject({ mode: "Shorten", dialogue: { meetingId: "m1", turns: [
    { question: "How does this work?", answer: "The variant stores one value.", hadImages: true },
  ] } });
  expect(sent[2]).not.toHaveProperty("agent");
  expect(sent[2].images).toEqual([frame]);
  expect(JSON.stringify(sent[2].dialogue)).not.toContain(frame.data);
  expect(capture).toHaveBeenCalledTimes(1);

  act(() => finish("One value."));
  fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  expect(screen.getByText("From history")).toBeInTheDocument();
  expect(screen.getByAltText("Attached image 1")).toHaveAttribute("src", "data:image/png;base64,AQ==");
  await submitQuestion("What else is at the top of the screenshot?");
  expect(sent[3]).toMatchObject({ mode: "AskQuestion", images: [frame], dialogue: { imageProvider: "codex_cli" } });
  expect(sent[3].dialogue?.turns[0].answer).toBe("One value.");
  expect(sent[3].dialogue?.turns.map((turn) => turn.answer)).toEqual([
    "One value.", "The variant stores one value.",
  ]);
  expect(JSON.stringify(sent[3].dialogue)).not.toContain(frame.data);
  expect(capture).toHaveBeenCalledTimes(1);
});

async function submitQuestion(text: string) {
  const input = screen.getByLabelText("Ask a question");
  fireEvent.change(input, { target: { value: text } });
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
}

function holdQueue() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const pending = inTurn(() => gate);
  return async () => { release(); await pending; };
}

it("reserves a decision before an observer can reenter, even on synchronous failure", async () => {
  const trace: string[] = [];
  let nested!: Promise<void>;
  const outer = inTurn(() => {
    trace.push("outer");
    nested = inTurn(() => { trace.push("observer"); });
    trace.push("release");
    throw new Error("refused");
  });
  await expect(outer).rejects.toThrow("refused");
  await nested;
  expect(trace).toEqual(["outer", "release", "observer"]);
});

it("resetting an overlay releases its queue even if it reopens on the same meeting id", async () => {
  const release = holdQueue();
  const trace: string[] = [];
  try {
    stream().resetForMeeting();
    void inTurn(() => { trace.push("current"); });
    expect(trace).toEqual(["current"]);
  } finally {
    await release();
  }
});

function startAutomatic() {
  useLiveAgent.setState({ access: null });
  const request = beginLiveRequest("Assist");
  const requestId = request.id;
  const done = runUserAction("Assist", "Early?", { request })
    .catch(() => {});
  const ref = { requestId, segmentId: "line", question: "Early?", early: true, done };
  useQuestionStore.getState().setAutoAnswer(ref);
  return ref;
}

it("withdraws an early answer during transcript preparation before it can reach IPC", async () => {
  const ref = startAutomatic();
  expect(stream().pendingRequestId).toBe(ref.requestId);
  await stopAutoAnswer(ref);
  await ref.done;
  expect(sent).toEqual([]);
  expect(stream().phase).toBe("idle");
});

it("submits just the manual answer when it takes over during preparation", async () => {
  const ref = startAutomatic();
  await runYourAction("Assist", "Manual");
  await ref.done;
  expect(sent.map((r) => r.requestId)).toEqual([expect.not.stringMatching(/^early$/)]);
  expect(stream().pendingRequestId).toBe(sent[0].requestId);
});

it("binds a shortcut opened during generation to the answer visible when Ask appears", async () => {
  render(<ModeButtons />);
  await act(async () => { await runYourAction("AskQuestion", "First", [frame]); });
  act(() => {
    stream().startStream("AskQuestion", "model", "codex_cli", { requestId: sent[0].requestId });
    stream().appendToken("First answer");
    window.dispatchEvent(new CustomEvent(ASK_TOGGLE_EVENT, { detail: "focus" }));
  });
  expect(screen.queryByLabelText("Ask a question")).toBeNull();
  act(() => stream().endStream(20));
  expect(screen.getByText("From history")).toBeInTheDocument();
  await submitQuestion("Another detail?");
  expect(sent[1].images).toEqual([frame]);
  expect(sent[1].dialogue?.turns[0].answer).toBe("First answer");
});

it("keeps a queued screenshot for the next draft and advances its dialogue after success", async () => {
  await runYourAction("AskQuestion", "First", [frame]);
  finish("First answer");
  let resolve!: () => void;
  const waiting = new Promise<void>((done) => { resolve = done; });
  mockIPC((cmd, args) => {
    if (cmd === "generate_assist") {
      sent.push(args as typeof sent[number]);
      return waiting;
    }
  }, { shouldMockEvents: true });
  vi.stubGlobal("createImageBitmap", async () => ({ width: 10, height: 10, close() {} }));
  render(<ModeButtons />);
  fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  await submitQuestion("Second");
  act(() => stream().startStream("AskQuestion", "model", "codex_cli", { requestId: sent[1].requestId }));
  await act(async () => deliverScreenshot(new File([new Uint8Array([2])], "new.png", { type: "image/png" })));
  await act(async () => {
    stream().appendToken("Second answer");
    stream().endStream(20);
    resolve();
    await waiting;
  });
  expect(await screen.findByAltText("Attached image 1")).toHaveAttribute("src", "data:image/png;base64,Ag==");
  await submitQuestion("Third");
  expect(sent[2].images).toEqual([changed]);
  expect(sent[2].dialogue?.turns.map((t) => t.answer)).toEqual(["Second answer", "First answer"]);
});

async function streamingAutomatic() {
  await runYourAction("AskQuestion", "First", [frame]);
  finish("Previous unrelated answer");
  const ref = startAutomatic();
  await ref.done;
  stream().startStream("Assist", "model", "codex_cli", { requestId: ref.requestId });
  stream().appendToken("Still writing");
  mockIPC((cmd, args) => {
    if (cmd === "cancel_generation") { stream().endStream(5, true); return true; }
    if (cmd === "generate_assist") sent.push(args as typeof sent[number]);
  }, { shouldMockEvents: true });
}

it("keeps an older branch and its image together beyond the chronological context budget", async () => {
  await runYourAction("AskQuestion", "Original?", [frame]);
  finish("Original");
  const id = stream().currentId!;
  for (let i = 0; i < 5; i++) {
    await runYourAction("AskQuestion", "Other?", [changed]);
    finish("Unrelated " + i);
  }
  stream().setResponseTab(`resp-${id}`);
  await runYourAction("Shorten");
  finish("Abridged");
  await runYourAction("AskQuestion", "More?");
  const follow = sent[sent.length - 1];
  expect(follow.dialogue?.turns.map((t) => t.answer)).toEqual(["Abridged", "Original"]);
  expect(follow.images).toEqual([frame]);
});

it("a withdrawn preview removes its finished continuation and pin", async () => {
  const ref = startAutomatic();
  await ref.done;
  finish("Unfinished question");
  await runYourAction("Shorten");
  finish("Summary");
  const child = sent[1].requestId;
  stream().pinResponse(stream().currentId!);
  await stopAutoAnswer(ref);
  expect(stream().responseHistory).toEqual([]);
  expect(stream().pinnedResponses).toEqual([]);
  expect(stream().isDiscarded(child)).toBe(true);
  expect(stream().currentContent).toBe("");
});

it("withdraws a dependent action during async transcript preparation", async () => {
  const ref = startAutomatic();
  await ref.done;
  finish("Withdrawn");
  const next = runYourAction("Shorten");
  const failed = expect(next).rejects.toThrow();
  await stopAutoAnswer(ref);
  await failed;
  expect(sent).toHaveLength(1);
  expect(stream().phase).toBe("idle");
});

it("does not withdraw the only subject of a queued answer transformation", async () => {
  await streamingAutomatic();
  await expect(runYourAction("Shorten")).rejects.toThrow();
  expect(sent).toHaveLength(2);
  expect(stream().isStreaming).toBe(true);
});

it("keeps the target fixed even when the answer finishes inside the decision queue", async () => {
  await streamingAutomatic();
  const release = holdQueue();
  const outcome = runYourAction("FollowUp").then(() => "sent", () => "refused");
  stream().endStream(15);
  await release();
  expect(await outcome).toBe("refused");
  expect(sent).toHaveLength(2);
  expect(stream().responseHistory[0].content).toBe("Still writing");
});

it("does not send an empty transformation from the Shorten button while Auto-Answer writes", async () => {
  await streamingAutomatic();
  render(<ModeButtons />);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^Short/ }));
    await inTurn(() => {});
  });
  expect(sent).toHaveLength(2);
  expect(stream().isStreaming).toBe(true);
  act(() => stream().endStream(20));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Short/ })); });
  expect(sent[2].dialogue?.turns[0].answer).toBe("Still writing");
});

it("pins the actual recipient of each action, independent of the image tier", async () => {
  const { cliAgentConfigs } = useConfigStore.getState();
  const change = (tier: "fast_model" | "deep_model", value: string) => {
    const configs = useConfigStore.getState().cliAgentConfigs;
    useConfigStore.setState({ cliAgentConfigs: { ...configs, codex_cli: { ...configs.codex_cli, [tier]: value } } });
  };
  try {
    const access = useLiveAgent.getState().access!;
    useLiveAgent.setState({ access: null });
    change("fast_model", "fast");
    change("deep_model", "deep");
    const results: boolean[] = [];
    for (const mode of ["Recap", "Shorten"]) {
      if (mode === "Shorten") {
        useLiveAgent.setState({ access: { ...access, request: { ...access.request, mode: "autonomous" } } });
      }
      for (const tier of ["deep_model", "fast_model"] as const) {
        const release = holdQueue();
        const pending = runYourAction(mode).then(() => true, () => false);
        change(tier, mode + tier);
        await release();
        results.push(await pending);
        if (stream().phase === "sending") finish("Response");
      }
    }
    expect(results).toEqual([false, true, true, false]);
  } finally {
    useConfigStore.setState({ cliAgentConfigs });
  }
});

it("never hands a queued Interview draft and its pasted pixels to another meeting", async () => {
  useLiveAgent.setState({ access: null });
  const release = holdQueue();
  const outcome = runYourAction("AskQuestion", "Only for meeting one", [frame]).then(() => "sent", () => "cancelled");
  useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
  stream().resetForMeeting();
  await release();
  expect(await outcome).toBe("cancelled");
  expect(sent).toHaveLength(0);
  expect(stream().phase).not.toBe("sending");
});

it("rechecks ownership immediately before IPC, after asynchronous transcript lookup", async () => {
  useLiveAgent.setState({ access: null });
  const running = runUserAction("AskQuestion", "Question one", { images: [frame] });
  expect(stream().phase).toBe("sending");
  useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
  stream().resetForMeeting();
  stream().setPending("Assist", "second");
  await expect(running).rejects.toThrow(/Nothing sent/);
  expect(sent).toHaveLength(0);
  expect(stream().pendingRequestId).toBe("second");
});

it("does not give queued Interview work a new grant or a new provider", async () => {
  const access = useLiveAgent.getState().access;
  useLiveAgent.setState({ access: null });
  const release = holdQueue();
  const pending = runYourAction("Assist", "A question");
  useLiveAgent.setState({ access });
  await release();
  await expect(pending).rejects.toThrow(/Nothing sent/);
  useLiveAgent.setState({ access: null });
  const releaseAgain = holdQueue();
  const image = runYourAction("AskQuestion", "Image", [frame]);
  useConfigStore.setState({ llmProvider: "claude_cli" });
  await releaseAgain();
  await expect(image).rejects.toThrow(/Nothing sent/);
  expect(sent).toHaveLength(0);
});

it("freezes the chosen text even if the selected tab changes while a transformation waits", async () => {
  await runYourAction("AskQuestion", "First", [frame]);
  finish("First answer");
  const first = stream().currentId!;
  await runYourAction("AskQuestion", "Second", [changed]);
  finish("Second answer");
  stream().setResponseTab(`resp-${first}`);
  const release = holdQueue();
  const transform = runYourAction("Shorten");
  stream().setResponseTab("current");
  await release();
  await transform;
  expect(sent[2].dialogue?.turns.map((turn) => turn.answer)).toEqual(["First answer"]);
  expect(sent[2].images).toEqual([frame]);
  finish("Short");
  await runYourAction("AskQuestion", "More?");
  expect(sent[3].images).toEqual([frame]);
});

it("keeps the requested transcript range without consuming the next one while queued", async () => {
  const { contextScope, contextScopeSticky } = useConfigStore.getState();
  try {
    useConfigStore.setState({ contextScope: { kind: "minutes", minutes: 5 }, contextScopeSticky: false });
    const release = holdQueue();
    const pending = runYourAction("Assist", "What was discussed?");
    useConfigStore.setState({ contextScope: { kind: "minutes", minutes: 10 } });
    await release();
    await pending;
    expect(sent[0]).toMatchObject({ scope: { kind: "minutes", minutes: 5 } });
    expect(useConfigStore.getState().contextScope).toEqual({ kind: "minutes", minutes: 10 });
  } finally {
    useConfigStore.setState({ contextScope, contextScopeSticky });
  }
});

it("keeps the chosen answer and its images together when Auto-Answer finishes during composition", async () => {
  await runYourAction("AskQuestion", "Picture", [frame]);
  finish("Original description");
  render(<ModeButtons />);
  fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  expect(screen.getByText("From history")).toBeInTheDocument();
  const text = "What is at the top?";
  fireEvent.change(screen.getByLabelText("Ask a question"), { target: { value: text } });
  await act(async () => {
    await runUserAction("Assist", "Another topic?", { request: beginLiveRequest("Assist") });
  });
  act(() => finish("Other speaker"));
  const input = screen.getByLabelText("Ask a question");
  expect(input).toHaveValue(text);
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
  expect(sent[2].images).toEqual([frame]);
  expect(sent[2].dialogue?.turns.map((t) => t.answer)).toEqual(["Original description"]);
  expect(sent[2].dialogue?.imageProvider).toBe("codex_cli");
  expect(JSON.stringify(sent[2].dialogue)).not.toContain(frame.data);
});

it("reports a cancelled agent submission as a failure and returns its draft", async () => {
  const release = holdQueue();
  const onSent = vi.fn();
  const onFailed = vi.fn();
  const settled = new Promise<void>((resolve) => {
    sendAsk({ typed: "Where?", images: [frame], fallbackError: "failed", onSent, onFailed,
      onSending: (sending) => { if (!sending) resolve(); } });
  });
  useLiveAgent.setState({ access: null });
  await release();
  await settled;
  expect(sent).toHaveLength(0);
  expect(onSent).not.toHaveBeenCalled();
  expect(onFailed).toHaveBeenCalledWith("Where?");
});

it("keeps a cancelled draft for retry with its original image selection in the same meeting", async () => {
  await runYourAction("AskQuestion", "First", [frame, changed]);
  finish("First answer");
  render(<ModeButtons />);
  const open = () => fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  open();
  fireEvent.click(screen.getByLabelText("Remove image 1"));
  const release = holdQueue();
  await submitQuestion("A detail?");
  await act(async () => {
    useLiveAgent.setState({ access: null });
    await release();
    await inTurn(() => {});
  });
  expect(sent).toHaveLength(1);
  open();
  const input = screen.getByLabelText("Ask a question");
  expect(input).toHaveValue("A detail?");
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
  expect(sent[1].images).toEqual([changed]);
  expect(sent[1]).not.toHaveProperty("agent");
});

it("never restores the failed draft in the next meeting", async () => {
  render(<ModeButtons />);
  fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  const release = holdQueue();
  await submitQuestion("Meeting one");
  await act(async () => {
    useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
    useLiveAgent.setState({ access: null });
    stream().resetForMeeting();
    await release();
    await inTurn(() => {});
  });
  fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  expect(screen.getByLabelText("Ask a question")).toHaveValue("");
  expect(sent).toHaveLength(0);
});

it.each([true, false])("uses the actual Autonomous model for the source gallery (vision = %s)", async (vision) => {
  const os = vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
  const { cliAgentConfigs, cliAgentModels } = useConfigStore.getState();
  const info = (value: string, takes_images: boolean) => ({
    value, resolved_model: value, display_name: value, description: "", supports_effort: false, effort_levels: [], takes_images,
  });
  try {
    useConfigStore.setState({
      cliAgentConfigs: { ...cliAgentConfigs, codex_cli: { ...cliAgentConfigs.codex_cli, fast_model: "a", deep_model: "b" } },
      cliAgentModels: { ...cliAgentModels, codex_cli: [info("a", !vision), info("b", vision)] },
    });
    const access = useLiveAgent.getState().access!;
    useLiveAgent.setState({ access: { ...access, request: { ...access.request, mode: "autonomous" } } });
    render(<ModeButtons />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Settings for Assist/ })); });
    expect(screen.getByRole("switch", { name: "Auto-Answer" })).toBeTruthy();
    expect(screen.getAllByRole("slider")).toHaveLength(2);
    expect(screen.queryAllByRole("tab").length > 0).toBe(vision);
  } finally {
    cleanup();
    os.mockRestore();
    useConfigStore.setState({ cliAgentConfigs, cliAgentModels });
  }
});

it("reuses the exact pinned frames for another question, but never for automatic or unrelated tasks", async () => {
  await runYourAction("AskQuestion", "First image", [frame, changed]);
  finish("One topic");
  const id = stream().currentId!;
  stream().pinResponse(id);
  await runUserAction("Assist", "Automatic?");
  expect(sent[1].images).toBeUndefined();
  finish("Auto");
  stream().setResponseTab(`pinned-${id}`);
  await runYourAction("AskQuestion", "Another detail?");
  expect(sent[2].images).toEqual([frame, changed]);
  expect(sent[2].dialogue?.turns).toHaveLength(1);
  finish("Reply");
  await runYourAction("AskQuestion", "About these lines", undefined, { segmentIds: ["x"], count: 1 });
  expect(sent[3].images).toBeUndefined();
  finish("Lines");
  stream().setResponseTab(`pinned-${id}`);
  useLiveAgent.setState({ access: null });
  useConfigStore.setState({ llmProvider: "claude_cli" });
  await runYourAction("AskQuestion", "Other provider?");
  expect(sent[4].images).toBeUndefined();
  finish("Other provider");
  useConfigStore.setState({ llmProvider: "codex_cli" });
  stream().setResponseTab(`pinned-${id}`);
  useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
  await runYourAction("AskQuestion", "New meeting?");
  expect(sent[5].images).toBeUndefined();
  expect(sent[5].dialogue).toEqual({ meetingId: "m2", turns: [] });
  stream().resetForMeeting();
  expect(JSON.stringify(stream())).not.toContain(frame.data);
});

it("lets the user drop individual history images without changing the original answer", async () => {
  await runYourAction("AskQuestion", "Look here", [frame, changed]);
  finish("Two windows");
  render(<ModeButtons />);
  const open = () => fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  const remove = () => fireEvent.click(screen.getByLabelText("Remove image 1"));
  open();
  remove();
  await submitQuestion("What about the second window?");
  expect(sent[1].images).toEqual([changed]);
  act(() => finish("Second"));
  open();
  remove();
  await submitQuestion("Text only");
  expect(sent[2].images).toBeUndefined();
  expect(sent[2].dialogue?.imageProvider).toBeUndefined();
  expect(stream().responseHistory[1].origin?.snapshot?.images).toEqual([frame, changed]);
  act(() => {
    finish("Text reply");
    stream().setResponseTab(`resp-${stream().responseHistory[2].id}`);
  });
  open();
  expect(screen.getAllByAltText(/^Attached image/)).toHaveLength(2);
});

it("does not send a stale frame while a new image is being prepared", async () => {
  await runYourAction("AskQuestion", "First", [frame]);
  finish("Old code");
  let complete!: () => void;
  vi.stubGlobal("createImageBitmap", () => new Promise((resolve) => {
    complete = () => resolve({ width: 10, height: 10, close() {} });
  }));
  render(<ModeButtons />);
  fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  const input = screen.getByLabelText("Ask a question");
  const file = new File([new Uint8Array([2])], "new.png", { type: "image/png" });
  fireEvent.paste(input, { clipboardData: {
    items: [{ kind: "file", type: file.type, getAsFile: () => file }],
  } });
  await submitQuestion("What changed?");
  expect(sent).toHaveLength(1);
  await act(async () => complete());
  expect(await screen.findByAltText("Attached image 1")).toHaveAttribute("src", "data:image/png;base64,Ag==");
  await submitQuestion("What changed?");
  expect(sent[1].images).toEqual([changed]);
  expect(sent[1].dialogue?.imageProvider).toBeUndefined();
});

it("takes a new frame on manual Assist and releases it with a discarded answer", async () => {
  await runYourAction("AskQuestion", "Code", [frame]);
  finish("Explanation");
  useMeetingStore.setState({ assistSource: {
    kind: "window", window: { id: "1", title: "Other", app: "IDE", group: "g", minimized: false },
  } });
  capture.mockReturnValueOnce([changed]);
  await runYourAction("Assist");
  expect(sent[1].images).toEqual([changed]);
  expect(sent[1].dialogue?.imageProvider).toBeUndefined();
  stream().discardRequest(sent[1].requestId);
  finish("Discarded");
  expect(JSON.stringify(stream())).not.toContain(changed.data);
  expect(stream().responseHistory).toHaveLength(1);
});

it("carries the current and pinned answer across modes but honors picked lines and meeting boundaries", async () => {
  await runYourAction("AskQuestion", "Explain", [frame]);
  finish("Snapshot one");
  const id = stream().currentId!;
  stream().pinResponse(id);
  useLiveAgent.setState({ access: null });
  await runYourAction("Shorten");
  expect(sent[1].dialogue?.turns[0].answer).toBe("Snapshot one");
  finish("Short version");
  stream().setResponseTab(`pinned-${id}`);
  await runYourAction("FollowUp");
  expect(sent[2].dialogue?.turns[0].answer).toBe("Snapshot one");
  finish("Questions");
  await runYourAction("FollowUp", undefined, undefined, { segmentIds: ["s"], count: 1 });
  expect(sent[3].dialogue).toEqual({ meetingId: "m1", turns: [] });
  finish("New answer");
  useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
  await runYourAction("AskQuestion", "Now?");
  expect(sent[4].dialogue).toEqual({ meetingId: "m2", turns: [] });
});

describe("Overlay event lifecycle", () => {
  const originalActions = useAIActionsStore.getState().configs;
  function Harness({ questions = false }) {
    useStreamBuffer();
    return (
      <>
        <ModeButtons />
        <AIResponsePanel />
        {questions ? <QuestionDetector /> : null}
      </>
    );
  }
  async function mountOverlay(questions = false) {
    useTranscriptStore.setState({ segments: [] });
    useAIActionsStore.setState({
      configs: {
        ...originalActions,
        globalDefaults: { ...originalActions.globalDefaults, autoTrigger: true, questionDetection: true },
      },
    });
    render(<Harness questions={questions} />);
    await act(async () => {});
  }
  afterEach(async () => {
    cleanup();
    await Promise.resolve();
    await Promise.resolve();
    vi.useRealTimers();
    useAIActionsStore.setState({ configs: originalActions });
    useTranscriptStore.setState({ segments: [] });
  });
  async function fire(event: string, data: unknown) {
    await act(async () => {
      const speech = event.startsWith("transcript_") || event === "question_detected";
      await fireNative(event, speech ? { meeting_id: "m1", ...(data as object) } : data);
      await inTurn(() => {});
    });
  }
  async function startAnswer(id: string, mode: string, text: string) {
    const tags = { meeting_id: "m1", request_id: id };
    await fire("llm_stream_start", { ...tags, mode, provider: "codex_cli", model: "m" });
    expect(stream().streamRequestId).toBe(id);
    if (text) await fire("llm_stream_token", { ...tags, token: text });
  }
  async function endAnswer(id: string, cancelled = false) {
    await fire("llm_stream_end", { meeting_id: "m1", request_id: id, cancelled, latency_ms: 50 });
  }
  const quietLine = { id: "quiet", speaker: "Them", text: "Which file?", timestamp_ms: 120, is_final: true, confidence: 1 } as const;
  const previewLine = { ...quietLine, id: "voice", is_final: false, turn: "eager_end" };

  async function settleQuiet() {
    await act(async () => { await vi.advanceTimersByTimeAsync(1800); await inTurn(() => {}); });
  }
  async function quiet(text: string) {
    await act(async () => { useTranscriptStore.setState({ segments: [{ ...quietLine, text }] }); });
    await settleQuiet();
  }
  async function answerAt(i: number, label: string) {
    await startAnswer(sent[i].requestId, sent[i].mode, label);
    await endAnswer(sent[i].requestId);
  }
  function autonomous(meetingId: string) {
    useLiveAgent.setState({ access: { voice: false, request: {
      provider: "codex_cli", meetingId, mode: "autonomous", permission: "inherit", folder: null,
    } } });
  }

  it.each(["delay", "speech", "provider", "sources"])("a timer reset cannot expand the original grant (%s)", async change => {
    vi.useFakeTimers();
    const old = useAssistSourcesStore.getState();
    const provider = useConfigStore.getState().llmProvider;
    try {
      useLiveAgent.setState({ access: null });
      useAssistSourcesStore.setState({
        info: { m1: { workspace_id: "w", documents: 2, notes: 0, folders: [], servers: [] } },
        pills: { m1: { library: false, tools: false } },
      });
      await mountOverlay(true);
      await act(async () => { useTranscriptStore.setState({ segments: [quietLine] }); });
      act(() => {
        if (change === "provider") useConfigStore.setState({ llmProvider: "claude_cli" });
        else if (change === "sources") useAssistSourcesStore.getState().setPill("m1", "library", true);
        else autonomous("m1");
      });
      act(() => {
        if (change === "speech") {
          useTranscriptStore.setState({ segments: [quietLine, { ...quietLine, id: "more", text: "Take your time." }] });
        } else {
          useAIActionsStore.setState(({ configs }) => ({
            configs: { ...configs, globalDefaults: { ...configs.globalDefaults, autoAnswerDelayMs: 350 } },
          }));
        }
      });
      await settleQuiet();
      if (change === "sources") {
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ sources: { library: false } });
      } else {
        expect(sent).toHaveLength(0);
        expect(useQuestionStore.getState().questions[0].heldBack).toBe(true);
      }
    } finally {
      useConfigStore.setState({ llmProvider: provider });
      useAssistSourcesStore.setState(old);
    }
  });

  it.each(["before", "after"])("only the latest question can use a pending capture (old frame %s new timer)", async order => {
    vi.useFakeTimers();
    autonomous("m1");
    useMeetingStore.setState({ assistSource: selectedArea });
    const held = deferred<typeof frame[]>();
    capture.mockImplementationOnce(() => held.promise);
    await mountOverlay(true);
    await quiet(quietLine.text);
    expect(capture).toHaveBeenCalledOnce();
    const next = { ...quietLine, id: "other", text: "Which library?", timestamp_ms: 2400 };
    await act(async () => { useTranscriptStore.setState({ segments: [quietLine, next] }); });
    if (order === "after") await settleQuiet();
    await act(async () => { held.resolve([frame]); });
    await settleQuiet();
    expect(capture).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ customQuestion: next.text, images: [frame] });
    expect(cancellations).toHaveLength(0);
    await answerAt(0, "answer");
  });

  it("a quiet question can supersede an unsubmitted provider-signalled capture", async () => {
    vi.useFakeTimers();
    autonomous("m1");
    useMeetingStore.setState({ assistSource: selectedArea });
    const held = deferred<typeof frame[]>();
    capture.mockImplementationOnce(() => held.promise);
    await mountOverlay(true);
    render(<TranscriptListener />);
    await act(async () => {});
    await fire("transcript_final", { capture_id: 4, segment: { ...quietLine, turn: "end" } });
    expect(capture).toHaveBeenCalledOnce();
    const next = { ...quietLine, id: "second", text: "Which library?", timestamp_ms: 2400 };
    await fire("transcript_final", { capture_id: 4, segment: next });
    await act(async () => { held.resolve([frame]); });
    await settleQuiet();
    expect(sent.map(s => s.customQuestion)).toEqual([next.text]);
    expect(cancellations).toHaveLength(0);
  });

  it("does not replay an agent turn once it has crossed IPC", async () => {
    vi.useFakeTimers();
    autonomous("m1");
    await mountOverlay(true);
    await quiet(quietLine.text);
    await act(async () => { useTranscriptStore.setState({ segments: [
      quietLine, { ...quietLine, id: "other", text: "Which library?", timestamp_ms: 2400 },
    ] }); });
    await settleQuiet();
    expect(sent).toHaveLength(1);
    expect(sent[0].customQuestion).toBe(quietLine.text);
    expect(cancellations).toHaveLength(0);
    await answerAt(0, "answer");
    await settleQuiet();
    expect(sent).toHaveLength(1);
  });

  it("activating another meeting replaces the request ledger, even with identical request ids", () => {
    const original = stream().turns;
    original.reject("same-id");
    useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
    stream().resetForMeeting();
    expect(stream().turns).not.toBe(original);
    expect(stream().canStart("same-id")).toBe(true);
    expect(original.discarded("same-id")).toBe(true);
  });

  // Final lines emitted by the native accumulator. Its detector contributes
  // a question for a Russian sentence without punctuation.
  const project = "Где находится проект?";
  it.each([
    { change: "withdrawal", first: "Найдёшь проект?", next: "Найдёшь проект? Поиск уже отменён.", expected: null },
    { change: "new question", first: project, next: project + " Где находится архив", expected: "Где находится архив", detected: "Где находится архив" },
    { change: "extension", first: "Где находится проект", firstDetected: true, next: "Где находится проект для нашей игры", expected: "Где находится проект для нашей игры", detected: "Где находится проект для нашей игры" },
    { change: "repeat", first: project, next: project, expected: project },
    { change: "explicit", first: project, next: project + " Где находится архив?", expected: "Где находится архив?" },
  ])("reconciles the complete spoken revision before Autonomous dispatch ($change)", async row => {
    vi.useFakeTimers();
    autonomous("m1");
    await mountOverlay(true);
    render(<TranscriptListener />);
    await act(async () => {});
    async function final(id: string, text: string, detected?: string, timestamp_ms = 500) {
      const segment = { ...quietLine, id, text, timestamp_ms };
      await fire("transcript_final", { capture_id: 9, segment });
      if (detected) await fire("question_detected", {
        capture_id: 9, segment_id: id, text: detected, timestamp_ms, source: "Them", confidence: 0.9,
      });
    }
    await final("s1", row.first, row.firstDetected ? row.first : undefined);
    if (row.expected !== null) {
      await settleQuiet();
      expect(sent).toHaveLength(1);
      await answerAt(0, "initial answer");
    }
    if (row.change === "repeat") {
      await act(() => vi.advanceTimersByTimeAsync(110000));
      await final("s1", row.first);
      await final("s2", row.next, undefined, 110500);
    } else {
      await final("s1", row.next, row.detected);
    }
    await settleQuiet();
    const lines = useTranscriptStore.getState().segments;
    expect(lines[lines.length - 1].text).toBe(row.next);
    if (row.expected === null) {
      expect(sent).toHaveLength(0);
      // Only a subsequent explicit action has an outbound transcript. Check
      // that the withdrawal itself and the rest of the context survived.
      await act(async () => { await runYourAction("Assist"); });
      expect(sent).toHaveLength(1);
      const sentLines = JSON.parse(sent[0].transcriptSegments);
      expect(sentLines[sentLines.length - 1].text).toBe(row.next);
    } else if (row.change === "repeat") {
      expect(lines).toHaveLength(2);
      expect(sent).toHaveLength(1);
    } else {
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ customQuestion: row.expected, agent: { mode: "autonomous" }, dialogue: { turns: [] } });
    }
  });

  it.each(["another question", "statement"])("a blocked provider turn never dispatches a superseded instruction (%s)", async variant => {
    autonomous("m1");
    await mountOverlay(true);
    render(<TranscriptListener />);
    const pending = deferred();
    const held = inTurn(() => pending.promise);
    const revised = variant === "statement" ? "The question is withdrawn." : "Which revision should we use?";
    try {
      for (const text of ["Which project should we use?", revised]) {
        await act(() => fireNative("transcript_final", {
          meeting_id: "m1", capture_id: 4, segment: { ...quietLine, text, turn: "end" },
        }));
      }
      expect(sent).toHaveLength(0);
    } finally {
      pending.resolve();
      await act(async () => { await held; await inTurn(() => {}); });
    }
    const expected = variant === "statement" ? [] : [revised];
    expect(sent.map(x => x.customQuestion)).toEqual(expected);
    expect(useQuestionStore.getState().questions.map(q => q.text)).toEqual(expected);
  });

  it.each([true, false])("removes a withdrawn provider question from the panel and history (automatic=%s)", async automatic => {
    autonomous("m1");
    await mountOverlay(true);
    render(<TranscriptListener />);
    if (!automatic) act(() => {
      const { configs } = useAIActionsStore.getState();
      useAIActionsStore.setState({ configs: { ...configs, globalDefaults: { ...configs.globalDefaults, autoTrigger: false } } });
    });
    const final = (text: string) => fire("transcript_final", {
      capture_id: 4, segment: { ...quietLine, text, turn: "end" },
    });
    await final("Which document?");
    expect(useQuestionStore.getState().questions.map(q => q.text)).toEqual(["Which document?"]);
    if (automatic) await answerAt(0, "Initial response");
    await final("The question has been withdrawn.");
    expect(sent).toHaveLength(automatic ? 1 : 0);
    expect(selectLiveHistory("Assist", true).turns).toEqual([]);
    expect(useQuestionStore.getState().questions).toHaveLength(0);
  });

  it.each(["before", "after", "inline", "rescored"])("only the matching Russian detection may arm the latest line (%s)", async order => {
    vi.useFakeTimers();
    autonomous("m1");
    await mountOverlay(true);
    render(<TranscriptListener />);
    const text = "Как устроен рендеринг";
    const obsolete = "Где находится архив";
    const hint = (words: string) => fire("question_detected", {
      capture_id: 3, segment_id: quietLine.id, segment_text: words, text: words,
      timestamp_ms: 120, source: "Them", confidence: 0.95,
    });
    if (order === "before") await hint(text);
    await fire("transcript_final", {
      capture_id: 3, segment: { ...quietLine, text, detected_question: order === "inline" ? text : undefined },
    });
    if (order === "after") await hint(text);
    if (order === "rescored") {
      await fire("transcript_final", {
        capture_id: 3, segment: { ...quietLine, text, detected_question: text },
      });
    }
    await hint(obsolete);
    await settleQuiet();
    expect(sent.map(x => x.customQuestion)).toEqual([text]);
    await answerAt(0, "response");
    await fire("transcript_final", { capture_id: 3, segment: { ...quietLine, text: "Задача больше не нужна." } });
    await hint(text);
    await settleQuiet();
    expect(sent).toHaveLength(1);
    expect(useQuestionStore.getState().questions).toHaveLength(0);
    expect(selectLiveHistory("Assist", true).turns).toEqual([]);
  });

  it("new interim words suspend the quiet timer until the corrected final arrives", async () => {
    vi.useFakeTimers();
    autonomous("m1");
    await mountOverlay(true);
    render(<TranscriptListener />);
    await fire("transcript_final", { capture_id: 3, segment: quietLine });
    await act(() => vi.advanceTimersByTimeAsync(1200));
    await fire("transcript_update", { capture_id: 3, segment: { ...quietLine, is_final: false, text: "Which file? Wait" } });
    await settleQuiet();
    expect(sent).toHaveLength(0);
    await fire("transcript_final", { capture_id: 3, segment: { ...quietLine, text: "Which file? Where is the archive?" } });
    await settleQuiet();
    expect(sent.map(x => x.customQuestion)).toEqual(["Where is the archive?"]);
  });

  it("close between selection and admission prevents manual work, even immediately after the click", async () => {
    autonomous("m1");
    await mountOverlay();
    const gate = deferred();
    const block = inTurn(() => gate.promise);
    const click = runYourAction("Assist", "Which file?");
    const outcome = click.then(() => "sent", () => "refused");
    const finish = vi.spyOn(ipc, "endMeeting").mockResolvedValue(undefined);
    const stop = vi.spyOn(ipc, "stopCapture").mockResolvedValue(undefined);
    const load = vi.spyOn(ipc, "listMeetings").mockResolvedValue([]);
    try {
      const ending = useMeetingStore.getState().endMeetingFlow();
      expect(beginLiveRequest("Assist").isCurrent()).toBe(false);
      gate.resolve();
      await act(async () => { await block; await ending; });
      expect(await outcome).toBe("refused");
      expect(sent).toHaveLength(0);
    } finally {
      gate.resolve();
      for (const spy of [finish, stop, load]) spy.mockRestore();
    }
  });

  function Logging() { useCallLogCapture(); return null; }

  it.each(["success", "cancelled", "untouched", "reply before event"])(
    "stop and native terminal result agree in the log, history and next request (%s)", async scenario => {
      useCallLogStore.getState().clearAll();
      autonomous("m1");
      await mountOverlay();
      render(<Logging />);
      await act(async () => {});
      await act(async () => { await runYourAction("Assist", "Task"); });
      const id = sent[0].requestId;
      await startAnswer(id, "Assist", "completed result");
      const reply = deferred<boolean>();
      const stop = vi.spyOn(ipc, "cancelGeneration").mockImplementationOnce(() => reply.promise);
      let stopped: Promise<void> | null = null;
      try {
        if (scenario !== "untouched") {
          act(() => { stopped = stopActiveAction("Assist"); });
          expect(stop).toHaveBeenCalledWith(id, "m1");
        }
        if (scenario === "reply before event") {
          reply.resolve(false);
          await act(async () => { await stopped; });
        }
        const cancelled = scenario === "cancelled";
        // The IPC event does not wait for the UI decision queue blocked on Stop.
        await act(async () => {
          await fireNative("llm_stream_end", { meeting_id: "m1", request_id: id, cancelled, total_tokens: 8, latency_ms: 33 });
        });
        reply.resolve(cancelled);
        await act(async () => { await stopped; });
        expect(useCallLogStore.getState().entries[0]?.status).toBe(cancelled ? "cancelled" : "complete");
        expect(stream().isDiscarded(id)).toBe(cancelled);
        expect(stream().responseHistory.map(r => r.content)).toEqual(cancelled ? [] : ["completed result"]);
        if (!cancelled) {
          expect(selectLiveHistory("Shorten").turns.map(t => t.answer)).toEqual(["completed result"]);
          await act(async () => { await runYourAction("Shorten"); });
          expect(sent[1].dialogue?.turns[0].answer).toBe("completed result");
        }
      } finally {
        reply.resolve(false);
        stop.mockRestore();
        useCallLogStore.getState().clearAll();
      }
    },
  );

  // Production serializes native stream messages. The Stop IPC reply is
  // independent, so interleave it at every boundary, including before start.
  const stopSchedules = [false, true].flatMap(won =>
    [0, 1, 2, 3].map(ack => ({ won, ack })));
  it.each(stopSchedules)("arbitrates pending Stop (won=$won, reply at $ack)", async ({ won, ack }) => {
    await mountOverlay();
    useCallLogStore.getState().clearAll();
    render(<Logging />);
    await act(async () => { await runYourAction("Assist", "Task"); });
    const request_id = sent[0].requestId;
    const ids = { meeting_id: "m1", request_id };
    const events = [
      () => fireNative("llm_stream_start", { ...ids, mode: "Assist", provider: "codex_cli", model: "m" }),
      () => fireNative("llm_stream_token", { ...ids, token: "answer" }),
      () => fireNative("llm_stream_end", { ...ids, cancelled: won, total_tokens: 1, latency_ms: 50 }),
    ];
    const reply = deferred<boolean>();
    const stop = vi.spyOn(ipc, "cancelGeneration").mockReturnValueOnce(reply.promise);
    try {
      let waiting: Promise<void> | null = null;
      act(() => { waiting = stopActiveAction("Assist"); });
      expect(stop).toHaveBeenCalledWith(request_id, "m1");
      expect(stream().canDispatch(request_id)).toBe(false);
      for (let i = 0; i <= events.length; i++) {
        if (i === ack) {
          reply.resolve(won);
          await act(async () => { await waiting; });
        }
        if (i < events.length) await act(events[i]);
      }
      // Neither a duplicate terminal nor an impossible late first token can
      // revive a cancelled request or erase an already committed completion.
      await act(events[2]);
      await act(events[0]);
      await act(events[1]);
      expect(stream().isRunning(request_id)).toBe(false);
      expect(stream().stopping).toBe(false);
      expect(stream().isDiscarded(request_id)).toBe(won);
      expect(stream().responseHistory.map(r => r.content)).toEqual(won ? [] : ["answer"]);
      expect(selectLiveHistory("Assist", true).turns.map(t => t.answer)).toEqual(won ? [] : ["answer"]);
      expect(useCallLogStore.getState().entries.map(e => e.status)).toEqual([won ? "cancelled" : "complete"]);
    } finally {
      reply.resolve(won);
      stop.mockRestore();
      useCallLogStore.getState().clearAll();
    }
  });

  it.each([true, false, "transport failure"] as const)(
    "isolates a deferred stop from a new meeting reusing the request ID (%s)", async outcome => {
      await mountOverlay();
      await act(async () => { await runYourAction("Assist", "A", [frame]); });
      const id = sent[0].requestId;
      await startAnswer(id, "Assist", "old");
      const reply = deferred<boolean>();
      const stop = vi.spyOn(ipc, "cancelGeneration").mockReturnValueOnce(reply.promise);
      try {
        let waiting: Promise<void> | null = null;
        act(() => { waiting = stopActiveAction("Assist")?.catch(() => {}) ?? null; });
        await act(async () => {
          stream().resetForMeeting();
          useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
        });
        const fresh = { meeting_id: "m2", request_id: id };
        await fire("llm_stream_start", { ...fresh, mode: "Assist", provider: "codex_cli", model: "m" });
        await fire("llm_stream_token", { ...fresh, token: "new" });
        if (outcome === "transport failure") reply.reject(new Error("disconnected"));
        else reply.resolve(outcome);
        await act(async () => { await waiting; });
        await endAnswer(id, true); // late m1 terminal
        expect(stream().isRunning(id)).toBe(true);
        expect(stream().isDiscarded(id)).toBe(false);
        await fire("llm_stream_end", { ...fresh, latency_ms: 10 });
        expect(stream().responseHistory.map(row => row.content)).toEqual(["new"]);
        expect(selectLiveHistory("AskQuestion").snapshot).toBeUndefined();
      } finally {
        reply.resolve(false);
        stop.mockRestore();
      }
    },
  );

  it.each(["saving", "no question", "immediate"])("no automatic agent work while End is saving (%s)", async which => {
    vi.useFakeTimers();
    await mountOverlay(true);
    render(<TranscriptListener />);
    await act(async () => { autonomous("m1"); });
    const stop = vi.spyOn(ipc, "stopCapture").mockResolvedValue(undefined);
    const end = vi.spyOn(ipc, "endMeeting").mockResolvedValue(undefined);
    const load = vi.spyOn(ipc, "listMeetings").mockResolvedValue([]);
    const saving = deferred();
    const saved = deferred();
    const persist = vi.spyOn(ipc, "appendTranscriptSegment").mockImplementation(async () => {
      saving.resolve();
      if (which !== "immediate") await saved.promise;
    });
    try {
      useMeetingStore.setState({ lastPersistedIndex: 0, isRecording: true });
      await fire("transcript_final", { capture_id: 3, segment: { ...quietLine, text: which === "no question" ? "Что ж." : project } });
      expect(sent).toHaveLength(0);
      const ending = useMeetingStore.getState().endMeetingFlow();
      await saving.promise;
      if (which === "immediate") await act(async () => { await ending; });
      await settleQuiet();
      saved.resolve();
      await act(async () => { await ending; });
      expect(end).toHaveBeenCalledWith("m1");
      expect(sent).toHaveLength(0);
    } finally {
      saved.resolve();
      for (const spy of [stop, end, load, persist]) spy.mockRestore();
      useMeetingStore.setState({ isRecording: false });
    }
  });

  it.each(["pinned", "running"] as const)("a revised line preserves a separate %s Autonomous task and its image", async (status) => {
    useLiveAgent.setState({ access: null });
    vi.useFakeTimers();
    await mountOverlay(true);
    await quiet(quietLine.text);
    await answerAt(0, "earlier auto");
    act(() => autonomous("m1"));
    await act(async () => { await runYourAction("AskQuestion", "Separate task", [changed]); });
    const id = sent[1].requestId;
    expect(sent[1].agent?.mode).toBe("autonomous");
    await startAnswer(id, "AskQuestion", "my independent task");
    if (status === "pinned") {
      await endAnswer(id);
      act(() => stream().pinResponse(stream().currentId!));
    }
    await quiet("Which file? Which library?");
    expect(stream().isDiscarded(sent[0].requestId)).toBe(true);
    expect(stream().isDiscarded(id)).toBe(false);
    expect(cancellations).not.toContain(id);
    if (status === "running") {
      expect(stream().isRunning(id)).toBe(true);
      expect(sent).toHaveLength(2);
      await endAnswer(id);
    } else {
      expect(stream().pinnedResponses.map(r => r.requestId)).toEqual([id]);
      expect(sent[2].dialogue?.turns.map(t => t.answer)).toEqual(["my independent task"]);
      expect(sent[2].images).toBeUndefined();
    }
    expect(stream().responseHistory.map(r => r.requestId)).toEqual([id]);
  });

  it("a failed stop of a dependent turn cannot publish it or replay the corrected task", async () => {
    vi.useFakeTimers();
    await mountOverlay(true);
    await quiet(quietLine.text);
    await answerAt(0, "withdrawn");
    await act(async () => { await runYourAction("Shorten"); });
    const id = sent[1].requestId;
    await startAnswer(id, "Shorten", "stale derivative");
    const stop = vi.spyOn(ipc, "cancelGeneration").mockRejectedValueOnce(new Error("stop refused"));
    try {
      await quiet("Which file? Which library?");
      expect(stop).toHaveBeenCalledWith(id, "m1");
      expect(stream().isDiscarded(id)).toBe(true);
      expect(stream().isRunning(id)).toBe(true);
      expect(stream().stopping).toBe(false);
      await endAnswer(id);
      await settleQuiet();
      expect(stream().responseHistory).toEqual([]);
      expect(sent).toHaveLength(2);
    } finally {
      stop.mockRestore();
    }
  });

  it("a quiet Assistant correction excludes the superseded answer even without a turn signal", async () => {
    vi.useFakeTimers();
    await mountOverlay(true);
    await quiet(quietLine.text);
    await answerAt(0, "obsolete result");
    await quiet("Which file? Which library?");
    expect(sent[0].agent?.mode).toBe("assistant");
    expect(sent[1].dialogue?.turns).toEqual([]);
    expect(stream().responseHistory).toEqual([]);
    await answerAt(1, "corrected");
    await quiet(quietLine.text);
    expect(sent).toHaveLength(2);
    expect(stream().responseHistory.map(r => r.content)).toEqual(["corrected"]);
  });

  it("Say takes the visible preview and never takes a hidden image", async () => {
    useLiveAgent.setState({ access: null });
    await mountOverlay(true);
    await act(async () => { await runYourAction("AskQuestion", "Old?", [frame]); });
    await answerAt(0, "previous topic");
    await fire("transcript_update", { segment: previewLine });
    await answerAt(1, "visible preview");
    expect(stream().currentContent).toBe("visible preview");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Say/ })); });
    expect(sent[2].dialogue?.turns[0].answer).toBe("visible preview");
    expect(sent[2].images).toBeUndefined();
    await answerAt(2, "derived from draft");
    await fire("transcript_update", { segment: { ...previewLine, turn: "resumed" } });
    expect(stream().responseHistory.map(r => r.content)).toEqual(["previous topic"]);
  });

  it.each(["mode", "next line", "disabled"])("resumed targets its own preview after a change of %s", async (change) => {
    const access = useLiveAgent.getState().access;
    useLiveAgent.setState({ access: null });
    await mountOverlay(true);
    await fire("transcript_update", { segment: previewLine });
    await answerAt(0, "wrong draft");
    if (change === "mode") act(() => useLiveAgent.setState({ access }));
    if (change === "disabled") act(() => {
      const { configs } = useAIActionsStore.getState();
      useAIActionsStore.setState({ configs: { ...configs, globalDefaults: { ...configs.globalDefaults, autoTrigger: false } } });
    });
    if (change === "next line") {
      await fire("transcript_final", { segment: { ...quietLine, text: "How does this work?", turn: "end" } });
      await answerAt(1, "second");
    }
    await fire("transcript_update", { segment: { ...previewLine, turn: "resumed" } });
    expect(stream().responseHistory.map(r => r.content)).toEqual(change === "next line" ? ["second"] : []);
    expect(stream().currentContent).not.toBe("wrong draft");
  });

  function TranscriptListener() {
    useTranscript();
    return null;
  }
  async function switchMeeting() {
    await act(async () => {
      useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
      useQuestionStore.getState().clear();
      useTranscriptStore.getState().clearSegments();
      stream().resetForMeeting();
      autonomous("m2");
    });
  }

  it("delayed speech, unowned events and old generations cannot trigger Autonomous in B", async () => {
    vi.useFakeTimers();
    await mountOverlay(true);
    render(<TranscriptListener />);
    await act(async () => {});
    await switchMeeting();
    const segment = { ...quietLine, turn: "end" };
    for (const meeting_id of ["m1", undefined]) {
      await fire("transcript_update", { meeting_id, segment: previewLine });
      await fire("transcript_final", { meeting_id, segment });
      await fire("question_detected", { meeting_id, source: "Them", text: quietLine.text, timestamp_ms: 120 });
    }
    const current = { meeting_id: "m2", capture_id: 11 };
    await fire("transcript_update", { ...current, segment: { ...quietLine, text: "", is_final: false } });
    await fire("transcript_final", { ...current, capture_id: 10, segment });
    await settleQuiet();
    expect(useTranscriptStore.getState().segments).toEqual([]);
    expect(useQuestionStore.getState().questions).toEqual([]);
    expect(sent).toHaveLength(0);
    await fire("transcript_final", { ...current, segment: quietLine });
    await settleQuiet();
    expect(useTranscriptStore.getState().segments.map(s => s.text)).toEqual([quietLine.text]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ dialogue: { meetingId: "m2", turns: [] }, agent: { mode: "autonomous" } });
  });

  it("a delayed model result cannot become a turn of B or interrupt its current answer", async () => {
    await mountOverlay();
    await act(async () => { await runYourAction("Assist", "Old?"); });
    await switchMeeting();
    await act(async () => { await runYourAction("Assist", "New?"); });
    const old = { meeting_id: "m1", request_id: sent[0].requestId };
    const now = { meeting_id: "m2", request_id: sent[1].requestId };
    await fire("llm_stream_start", { ...now, mode: "Assist", provider: "codex_cli", model: "m" });
    for (const tags of [old, { ...old, request_id: now.request_id }]) {
      await fire("llm_stream_start", { ...tags, mode: "Assist", provider: "codex_cli", model: "m" });
      await fire("llm_stream_token", { ...tags, token: "old" });
      await fire("llm_stream_end", { ...tags, cancelled: false, latency_ms: 90 });
    }
    expect(stream().responseHistory).toHaveLength(0);
    expect(stream().isRunning(now.request_id)).toBe(true);
    await fire("llm_stream_token", { ...now, token: "new" });
    await fire("llm_stream_end", { ...now, cancelled: false, latency_ms: 90 });
    expect(stream().responseHistory.map(t => t.content)).toEqual(["new"]);
  });

  const selectedArea = {
    kind: "area", area: {
      display: "test", monitor: { left: 0, right: 800, top: 0, bottom: 600 },
      crop: { left: 10, right: 400, top: 12, bottom: 220 },
    },
  } as const;

  describe("live Assist model", () => {
    const base = useConfigStore.getState();
    const defaults = {
      cliAgentConfigs: base.cliAgentConfigs, cliAgentModels: base.cliAgentModels, codexFastAssist: base.codexFastAssist,
    };
    const model = (value: string, levels: string[], vision = true) => ({
      value, resolved_model: value + "-exact", display_name: value, description: "", takes_images: vision,
      supports_effort: levels.length > 0, effort_levels: levels, default_effort: levels[levels.length - 1],
    });
    const models = [model("Normal", ["low", "medium"]), model("Expert", ["low", "high"]), model("Simple", [], false)];
    const picker = () => screen.getByRole("button", { name: /^Model for Assist/ });
    const choose = (name: string | RegExp) => fireEvent.click(within(screen.getByRole("dialog", { name: "Model for Assist" })).getByRole("button", { name }));

    beforeEach(() => {
      useConfigStore.setState({
        cliAgentModels: { ...defaults.cliAgentModels, codex_cli: models },
        cliAgentConfigs: { ...defaults.cliAgentConfigs, codex_cli: {
          ...defaults.cliAgentConfigs.codex_cli, fast_model: "Normal", fast_effort: "medium",
          deep_model: "Expert", deep_effort: "high",
        } },
      });
    });
    afterEach(() => useConfigStore.setState(defaults));

    it("switches the next Assist only, without mutating a running turn, history or Ask", async () => {
      await mountOverlay();
      const saved = useConfigStore.getState().cliAgentConfigs;
      expect(picker().textContent).toContain("Normal · Medium");
      fireEvent.click(picker());
      choose("Expert");
      expect(picker().textContent).toContain("Expert · High");
      choose("Low");
      fireEvent.keyDown(window, { key: "Escape" });
      expect(sent).toHaveLength(0);
      await act(async () => { await runYourAction("Assist"); });
      await startAnswer(sent[0].requestId, "Assist", "first answer");
      fireEvent.click(picker());
      choose("High");
      expect(sent[0]).toMatchObject({ agentTarget: { selected: "Expert", effort: "low", pinnedRevision: "Expert-exact" } });
      expect(cancellations).toEqual([]);
      await endAnswer(sent[0].requestId);
      await act(async () => { await runYourAction("Assist"); });
      expect(sent[1]).toMatchObject({ agentTarget: { selected: "Expert", effort: "high" } });
      expect(sent[1].dialogue?.turns[0]?.answer).toBe("first answer");
      await answerAt(1, "second");
      await act(async () => { await runYourAction("AskQuestion", "Which one?"); });
      expect(sent[2]).toMatchObject({ agentTarget: { selected: "Normal", effort: "medium" } });
      expect(useConfigStore.getState().cliAgentConfigs).toBe(saved);
    });

    it.each(["Standard", "Low"])("keeps an admitted capture bound while changing to %s", async selection => {
      vi.useFakeTimers();
      const fast = { id: "priority", name: "Fast", description: "" };
      useConfigStore.setState({
        codexFastAssist: true, cliAgentModels: { codex_cli: models.map(m => ({ ...m, service_tiers: [fast] })) },
      });
      useMeetingStore.setState({ assistSource: selectedArea });
      const held = deferred<typeof frame[]>();
      capture.mockImplementationOnce(() => held.promise);
      await mountOverlay(true);
      await quiet(quietLine.text);
      expect(capture).toHaveBeenCalledOnce();
      fireEvent.click(picker());
      choose(selection);
      await act(async () => { held.resolve([frame]); });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ images: [frame], agentTarget: { effort: "medium", serviceTier: "priority" } });
      expect(beginLiveRequest("Assist").agentTarget).toMatchObject(
        selection === "Standard" ? { serviceTier: "default" } : { effort: "low" },
      );
      await answerAt(0, "ok");
    });

    it("cancels while capability validation is pending, before capturing anything", async () => {
      const request = useLiveAgent.getState().access!.request;
      const held = deferred<boolean>();
      useLiveAgent.setState({ check: { request, allowed: held.promise } });
      try {
        useMeetingStore.setState({ assistSource: selectedArea });
        await mountOverlay(true);
        let turn!: Promise<unknown>;
        await act(async () => {
          turn = runYourAction("Assist", "Which file?").catch(error => error);
          await inTurn(() => {});
        });
        expect(stream().phase).toBe("sending");
        const { stopActiveAction } = await import("../lib/autoAnswer");
        await act(async () => { await stopActiveAction("Assist"); held.resolve(true); });
        expect(await turn).toBeInstanceOf(Error);
        expect(capture).not.toHaveBeenCalled();
        expect(sent).toHaveLength(0);
      } finally {
        useLiveAgent.setState({ check: undefined });
      }
    });

    it.each(["restore", "switch"])("rechecks the grant against the selected model on %s", async when => {
      const { LiveAgentButton } = await import("./LiveAgentButton");
      const settings = useConfigStore.getState();
      const probe = vi.spyOn(ipc, "liveAgentCapabilities").mockImplementation(async (_provider, _folder, model) => ({
        assistant: model === "Expert" ? ["review"] : ["ask", "review"], autonomous: ["ask", "review"], inherited: "ask",
      }));
      try {
        useConfigStore.setState({ _loaded: true, liveAgentPreferences: {
          codex_cli: { mode: "assistant", permission: "ask", folder: null },
        } });
        await mountOverlay(true);
        const select = () => { fireEvent.click(picker()); choose("Expert"); };
        if (when === "restore") select();
        render(<LiveAgentButton meetingId="m1" online remember />);
        if (when === "switch") select();
        await act(async () => {});
        expect(probe).toHaveBeenCalledWith("codex_cli", null, "Expert");
        expect(screen.getByRole("button", { name: /Agent mode.*Assistant/ }).getAttribute("aria-invalid")).toBe("true");
        await expect(runYourAction("Assist", "Which file?")).rejects.toThrow(/permissions/i);
        expect(sent).toHaveLength(0);
        expect(useLiveAgent.getState().access?.request.permission).toBe("ask");
        choose("Default");
        await act(async () => { await runYourAction("Assist", "Which file?"); });
        expect(sent[0]).toMatchObject({ agent: { permission: "ask" } });
      } finally {
        probe.mockRestore();
        useConfigStore.setState({ _loaded: settings._loaded, liveAgentPreferences: settings.liveAgentPreferences });
      }
    });

    it("uses the preferred Fast tier for manual and automatic Assist across meetings, preserving effort and Ask", async () => {
      vi.useFakeTimers();
      const fast = { id: "priority", name: "Fast", description: "" };
      useConfigStore.setState({
        codexFastAssist: true,
        cliAgentModels: { codex_cli: models.map((m) => ({ ...m, service_tiers: [fast] })) },
      });
      await mountOverlay(true);
      expect(picker().textContent).toContain("Normal · Medium · Fast");
      await quiet(quietLine.text);
      expect(sent[0]).toMatchObject({ agentTarget: {
        serviceTier: "priority", selected: "Normal", effort: "medium", pinnedRevision: "Normal-exact",
      } });
      await answerAt(0, "answer");
      expect(beginLiveRequest("AskQuestion").agentTarget).not.toHaveProperty("serviceTier");
      act(() => autonomous("m1"));
      await act(async () => { await runYourAction("Assist"); });
      expect(sent[1]).toMatchObject({ agentTarget: {
        serviceTier: "priority", selected: "Expert", effort: "high", pinnedRevision: "Expert-exact",
      } });
      await answerAt(1, "done");
      fireEvent.click(picker());
      choose("Standard");
      choose("Low");
      expect(beginLiveRequest("Assist").agentTarget).toMatchObject({ serviceTier: "default" });
      choose("Default");
      expect(beginLiveRequest("Assist").agentTarget).toMatchObject({ serviceTier: "priority", effort: "high" });
      choose("Standard");
      choose("Normal");
      expect(beginLiveRequest("Assist").agentTarget).toMatchObject({ serviceTier: "priority" });
      choose("Standard");
      act(() => useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting));
      act(() => autonomous("m2"));
      expect(beginLiveRequest("Assist").agentTarget).toMatchObject({ serviceTier: "priority", selected: "Expert" });
    });

    it("never substitutes Ultrafast or blocks Assist when the preferred tier is unavailable", async () => {
      const ultra = { id: "ultrafast", name: "Ultrafast", description: "" };
      useConfigStore.setState({
        codexFastAssist: true, cliAgentModels: { codex_cli: [{ ...models[0], service_tiers: [ultra] }] },
      });
      await mountOverlay();
      expect(picker().textContent).not.toContain("Fast");
      const request = beginLiveRequest("Assist");
      expect(() => request.validate()).not.toThrow();
      expect(request.agentTarget).not.toHaveProperty("serviceTier");
      expect(request.agentTarget).not.toHaveProperty("pinnedRevision");
    });

    it("binds speed independently of effort to Assist only and rejects revoked tiers", async () => {
      const accelerated = { ...models[0], service_tiers: [
        { id: "priority", name: "Fast", description: "2x speed" },
        { id: "ultrafast", name: "Ultrafast", description: "" },
      ] };
      useConfigStore.setState({ cliAgentModels: { codex_cli: [accelerated, models[1]] } });
      await mountOverlay();
      fireEvent.click(picker());
      choose("Fast");
      choose("Low");
      expect(beginLiveRequest("Assist").agentTarget).toMatchObject({ serviceTier: "priority", effort: "low" });
      expect(beginLiveRequest("AskQuestion").agentTarget).not.toHaveProperty("serviceTier");
      choose("Ultrafast");
      fireEvent.keyDown(window, { key: "Escape" });
      await act(async () => { await runYourAction("Assist"); });
      expect(sent[0]).toMatchObject({ agentTarget: { selected: "Normal", serviceTier: "ultrafast", effort: "low" } });
      await answerAt(0, "ok");
      fireEvent.click(picker());
      choose("Standard");
      expect(beginLiveRequest("Assist").agentTarget).toMatchObject({ serviceTier: "default" });
      choose("Fast");
      choose("Expert");
      expect(screen.queryByRole("group", { name: "Speed" })).toBeNull();
      expect(beginLiveRequest("Assist").agentTarget).not.toHaveProperty("serviceTier");
      choose("Normal");
      choose("Fast");
      act(() => useConfigStore.setState({ cliAgentModels: { codex_cli: models } }));
      expect(() => beginLiveRequest("Assist").validate()).toThrow(/no longer available/);
      choose("Default");
      expect(beginLiveRequest("Assist").agentTarget).not.toHaveProperty("serviceTier");
    });

    it("uses the latest pick and the existing screenshot for a waiting automatic answer", async () => {
      vi.useFakeTimers();
      useMeetingStore.setState({ assistSource: selectedArea });
      await mountOverlay(true);
      await act(async () => { useTranscriptStore.setState({ segments: [quietLine] }); });
      fireEvent.click(picker());
      choose("Expert");
      choose("Low");
      await settleQuiet();
      expect(capture).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ mode: "Assist", images: [frame], agentTarget: {
        selected: "Expert", effort: "low", listed: "Expert", pinnedRevision: "Expert-exact",
      } });
      await answerAt(0, "answer");
    });

    it("returns to the current tier and cannot leak a selection to another meeting", async () => {
      await mountOverlay();
      fireEvent.click(picker());
      choose("Low");
      act(() => autonomous("m1"));
      expect(picker().textContent).toContain("Normal · Low");
      choose("Default");
      expect(picker().textContent).toContain("Expert · High");
      choose("Normal");
      act(() => useMeetingStore.getState().setActiveMeeting({ id: "m1" } as Meeting));
      expect(useMeetingStore.getState().assistModel?.selected).toBe("Normal");
      act(() => useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting));
      expect(useMeetingStore.getState().assistModel).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("honors image and effort capabilities, stale revisions and reset in Interview", async () => {
      useLiveAgent.setState({ access: null });
      await mountOverlay();
      fireEvent.click(picker());
      choose(/^Simple/);
      expect(screen.queryByRole("group", { name: "Reasoning effort" })).toBeNull();
      const request = beginLiveRequest("Assist");
      expect(request.agentTarget).toMatchObject({ selected: "Simple", effort: "" });
      expect(() => request.validate(true)).toThrow();
      choose("Expert");
      expect(request.isCurrent()).toBe(false);
      expect(() => beginLiveRequest("Assist").validate(true)).not.toThrow();
      act(() => useConfigStore.setState({ cliAgentModels: {
        ...defaults.cliAgentModels, codex_cli: [models[0], { ...models[1], resolved_model: "other" }],
      } }));
      expect(() => beginLiveRequest("Assist").validate()).toThrow(/no longer available/);
      expect(screen.getByRole("alert").textContent).toContain("no longer available");
      choose("Default");
      expect(() => beginLiveRequest("Assist").validate()).not.toThrow();
      expect(beginLiveRequest("Assist").agentTarget?.pinnedRevision).toBeUndefined();
    });
  });

  it("resolves capture, default effort and speed when the quiet wait ends", async () => {
    vi.useFakeTimers();
    const cfg = useConfigStore.getState();
    try {
      const model = {
        value: "normal", resolved_model: "normal", display_name: "Normal", description: "",
        supports_effort: true, effort_levels: ["low", "medium"], takes_images: true,
        service_tiers: [{ id: "priority", name: "Fast" }],
      };
      useConfigStore.setState({
        cliAgentModels: { codex_cli: [model] },
        cliAgentConfigs: { ...cfg.cliAgentConfigs, codex_cli: { ...cfg.cliAgentConfigs.codex_cli, fast_model: "normal", fast_effort: "low" } },
      });
      await mountOverlay(true);
      await act(async () => { useTranscriptStore.setState({ segments: [quietLine] }); });
      act(() => {
        useMeetingStore.setState({ assistSource: selectedArea });
        useConfigStore.setState({ cliAgentConfigs: { ...cfg.cliAgentConfigs, codex_cli: {
          ...cfg.cliAgentConfigs.codex_cli, fast_model: "normal", fast_effort: "medium",
        } } });
      });
      await settleQuiet();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ agentTarget: { selected: "normal", effort: "medium" }, images: [frame] });
      await answerAt(0, "done");
      await act(async () => { useTranscriptStore.setState({ segments: [{ ...quietLine, id: "next", text: "Where?" }] }); });
      fireEvent.click(screen.getByRole("button", { name: /^Model for Assist/ }));
      fireEvent.click(within(screen.getByRole("group", { name: "Speed" })).getByRole("button", { name: "Fast" }));
      act(() => useMeetingStore.setState({ assistSource: null }));
      await settleQuiet();
      expect(sent[1]).toMatchObject({ agentTarget: { serviceTier: "priority" } });
      expect(sent[1].images).toBeUndefined();
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      useConfigStore.setState({ cliAgentModels: cfg.cliAgentModels, cliAgentConfigs: cfg.cliAgentConfigs });
    }
  });

  it.each(["quiet wait", "capture"])("respects a Knowledge revocation during %s", async (when) => {
    const old = useAssistSourcesStore.getState();
    try {
      useAssistSourcesStore.setState({
        info: { m1: { workspace_id: "w", documents: 2, notes: 0, folders: [], servers: [] } },
        pills: { m1: { library: true, tools: false } },
      });
      if (when === "quiet wait") vi.useFakeTimers();
      else useMeetingStore.setState({ assistSource: selectedArea });
      await mountOverlay(true);
      let resolve!: (images: typeof frame[]) => void;
      let answer: Promise<void> | undefined;
      if (when === "quiet wait") {
        await act(async () => { useTranscriptStore.setState({ segments: [quietLine] }); });
      } else {
        capture.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
        await act(async () => { answer = runYourAction("Assist", "Which document?"); await inTurn(() => {}); });
        expect(capture).toHaveBeenCalledOnce();
      }
      expect(sent).toHaveLength(0);
      const pill = screen.getByRole("switch", { name: /Knowledge/i });
      fireEvent.click(pill);
      expect(pill.getAttribute("aria-checked")).toBe("false");
      if (when === "quiet wait") await settleQuiet();
      else await act(async () => { resolve([frame]); await answer; });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ sources: { library: false, tools: false } });
      expect(stream().requestSources).toEqual({ library: false, tools: false });
      await answerAt(0, "ok");
    } finally {
      useAssistSourcesStore.setState(old);
    }
  });

  it("the Assist menu controls the next automatic screenshot without replacing the selected area", async () => {
    vi.useFakeTimers();
    const os = vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
    try {
      useMeetingStore.setState({ assistSource: selectedArea });
      await mountOverlay(true);
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Settings for Assist/ })); });
      const toggle = screen.getByRole("switch", { name: "Auto-Answer" });
      fireEvent.click(toggle);
      fireEvent.change(screen.getByRole("slider", { name: "Answer delay" }), { target: { value: "300" } });
      await quiet("Как работает этот код?");
      expect(capture).not.toHaveBeenCalled();
      expect(sent).toHaveLength(0);
      fireEvent.click(toggle);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(299); });
      expect(capture).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); await inTurn(() => {}); });
      expect(capture).toHaveBeenCalledOnce();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ mode: "Assist", customQuestion: "Как работает этот код?", images: [frame] });
    } finally {
      os.mockRestore();
    }
  });

  it("quiet-time Assist sends a fresh selected area, retains it for Say, and respects Off", async () => {
    vi.useFakeTimers();
    useMeetingStore.setState({ assistSource: selectedArea });
    await mountOverlay(true);
    await quiet("Как работает этот код?");
    expect(sent[0]).toMatchObject({
      mode: "Assist", customQuestion: "Как работает этот код?", images: [frame],
      agent: { mode: "assistant" }, sources: { library: true },
    });
    expect(sent[0].transcriptSegments).toContain("Как работает этот код?");
    await answerAt(0, "An example");
    capture.mockReturnValueOnce([changed]);
    await act(async () => { await runYourAction("WhatToSay"); });
    expect(sent[1].images).toEqual([frame]);
    await answerAt(1, "Example in brief");
    await quiet("А сейчас что изменилось?");
    expect(sent[2].images).toEqual([changed]);
    await answerAt(2, "Second");
    act(() => useMeetingStore.setState({ assistSource: null }));
    await quiet("Как протестировать решение?");
    expect(sent[3].images).toBeUndefined();
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it.each(["cancel", "source", "meeting", "auto-off"] as const)(
    "drops late automatic pixels and releases the reservation after %s", async change => {
      vi.useFakeTimers();
      useMeetingStore.setState({ assistSource: selectedArea });
      const held = deferred<typeof frame[]>();
      capture.mockImplementationOnce(() => held.promise);
      await mountOverlay(true);
      await quiet("What is this?");
      expect(capture).toHaveBeenCalledTimes(1);
      expect(stream().pendingRequestId).toBeTruthy();
      await act(async () => {
        if (change === "cancel") await stopActiveAction("Assist");
        if (change === "source") useMeetingStore.setState({ assistSource: null });
        if (change === "meeting") useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
        if (change === "auto-off") {
          const { configs } = useAIActionsStore.getState();
          useAIActionsStore.setState({ configs: { ...configs, globalDefaults: { ...configs.globalDefaults, autoTrigger: false } } });
        }
        held.resolve([frame]);
      });
      expect(sent).toHaveLength(0);
      expect(stream().pendingRequestId).toBeNull();
    },
  );

  it("an automatic question follows the latest dialogue even when browsing an older screenshot", async () => {
    await mountOverlay(true);
    await act(async () => { await runYourAction("AskQuestion", "Old?", [frame]); });
    await startAnswer(sent[0].requestId, "AskQuestion", "First");
    await endAnswer(sent[0].requestId);
    const id = stream().currentId!;
    await act(async () => { await runYourAction("AskQuestion", "Current?", [changed]); });
    await startAnswer(sent[1].requestId, "AskQuestion", "Latest");
    await endAnswer(sent[1].requestId);
    act(() => stream().setResponseTab(`resp-${id}`));
    await fire("transcript_final", { segment: {
      id: "s", speaker: "Them", text: "How does this work?", timestamp_ms: 111, is_final: true, confidence: 1, turn: "end",
    } });
    expect(sent[2].agent?.mode).toBe("assistant");
    expect(sent[2].dialogue?.turns[0].answer).toBe("Latest");
    expect(sent[2].images).toBeUndefined();
  });

  it("only confirmed answers advance the live branch, retaining their actual source launch", async () => {
    useLiveAgent.setState({ access: null });
    await mountOverlay(true);
    const line = { id: "rt", speaker: "Them", text: "Which file?", timestamp_ms: 12, is_final: false, confidence: 1 };
    await fire("transcript_update", { segment: { ...line, turn: "eager_end" } });
    const tags = { meeting_id: "m1", request_id: sent[0].requestId };
    await fire("llm_stream_start", { ...tags, mode: "Assist", provider: "codex_cli", model: "m", with_sources: true });
    await fire("llm_stream_token", { ...tags, token: "Draft" });
    await endAnswer(sent[0].requestId);
    expect(selectLiveHistory("Assist", true).turns).toEqual([]);
    await fire("transcript_final", { segment: { ...line, turn: "end", is_final: true } });
    expect(selectLiveHistory("Assist", true).turns[0]).toMatchObject({ answer: "Draft", withSources: true });
    await act(async () => { await runYourAction("Shorten"); });
    expect(sent[1].dialogue?.turns[0].withSources).toBe(true);
  });

  it("cannot shorten a withdrawn turn even if both decisions are waiting in the queue", async () => {
    useLiveAgent.setState({ access: null });
    await mountOverlay(true);
    const line = { id: "rt", speaker: "Them", text: "Which file?", timestamp_ms: 12, is_final: false, confidence: 1, turn: "eager_end" };
    await fire("transcript_update", { segment: line });
    await startAnswer(sent[0].requestId, "Assist", "Eager text");
    await endAnswer(sent[0].requestId);
    const release = holdQueue();
    await act(async () => {
      await fireNative("transcript_update", { meeting_id: "m1", segment: { ...line, turn: "resumed" } });
      fireEvent.click(screen.getByRole("button", { name: /^Short/ }));
      await release();
      await inTurn(() => {});
    });
    expect(stream().isDiscarded(sent[0].requestId)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("isolates quiet-wait answers and restores the original scope when the line grows", async () => {
    useLiveAgent.setState({ access: null });
    vi.useFakeTimers();
    await mountOverlay(true);
    const { contextScope, contextScopeSticky } = useConfigStore.getState();
    try {
      useConfigStore.setState({ contextScope: { kind: "since_last_same", minutes: 3 }, contextScopeSticky: true });
      const line = { id: "line", speaker: "Them", text: "Which file?", timestamp_ms: 102, is_final: true, confidence: 1 } as const;
      const update = async (text: string) => {
        await act(async () => { useTranscriptStore.setState({ segments: [{ ...line, text }] }); });
        await act(async () => { await vi.advanceTimersByTimeAsync(1750); await inTurn(() => {}); });
      };
      await update(line.text);
      expect(sent[0].dialogue?.meetingId).toBe("m1");
      await startAnswer(sent[0].requestId, "Assist", "Initial");
      await endAnswer(sent[0].requestId);
      await update("Which file? Which project?");
      expect(sent).toHaveLength(2);
      expect(stream().responseHistory).toHaveLength(0);
      expect(sent[1].dialogue?.turns).toEqual([]);
      expect(sent[1].scope?.since_ms).toBeNull();
    } finally {
      useConfigStore.setState({ contextScope, contextScopeSticky });
    }
  });

  it("Say receives the original Assist pixels and explanation even after the desktop changed", async () => {
    useMeetingStore.setState({ assistSource: {
      kind: "window", window: { id: "w", title: "Code", app: "IDE", group: "g", minimized: false },
    } });
    await mountOverlay();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Assist \(Space\)/ })); });
    await startAnswer(sent[0].requestId, "Assist", "The variant contains one value.");
    await endAnswer(sent[0].requestId);
    capture.mockReturnValueOnce([changed]);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Say/ })); });
    expect(sent[1]).toMatchObject({
      mode: "WhatToSay", images: [frame],
      dialogue: { imageProvider: "codex_cli", turns: [{ answer: "The variant contains one value.", hadImages: true }] },
    });
    expect(sent[1].agent).toBeUndefined();
    expect(capture).toHaveBeenCalledTimes(1);
    await startAnswer(sent[1].requestId, "WhatToSay", "I use a variant.");
    await endAnswer(sent[1].requestId);
    await act(async () => { await runYourAction("FollowUp"); });
    expect(sent[2].images).toEqual([frame]);
    expect(sent[2].dialogue?.turns[0].answer).toBe("I use a variant.");
  });

  it.each(["Shorten", "FollowUp", "WhatToSay"] as const)("actual events %s after stopped answer", async (mode) => {
    await runYourAction("AskQuestion", "First", [frame]);
    finish("Old context");
    await mountOverlay();
    await act(async () => {
      await runYourAction("Assist", "Second");
    });
    await startAnswer(sent[1].requestId, "Assist", "Visible partial");
    await endAnswer(sent[1].requestId, true);
    expect(stream().currentContent).toBe("Visible partial");
    expect(screen.getByText("Visible partial")).toBeTruthy();
    if (mode === "Shorten")
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /^Short/ }));
        await inTurn(() => {});
      });
    else
      await act(async () => {
        await runYourAction(mode).catch(() => {});
      });
    expect(sent).toHaveLength(3);
    expect(sent[2].dialogue?.turns.map(t => t.answer)).toEqual(["Old context"]);
    expect(sent[2].images).toEqual([frame]);
  });
  it("repeated final does not relaunch Autonomous on provider error", async () => {
    useLiveAgent.setState({
      access: {
        voice: false,
        request: {
          provider: "codex_cli",
          meetingId: "m1",
          mode: "autonomous",
          permission: "inherit",
          folder: null,
        },
      },
    });
    mockIPC(
      (cmd, args) => {
        if (cmd === "generate_assist") {
          sent.push(args as (typeof sent)[number]);
          throw new Error("Provider unavailable");
        }
        if (cmd === "get_agent_sessions" || cmd === "list_assist_windows" || cmd === "list_assist_screens")
          return [];
      },
      { shouldMockEvents: true },
    );
    await mountOverlay(true);
    const segment = {
      id: "s1",
      speaker: "Them",
      is_final: true,
      text: "Will you update the report?",
      timestamp_ms: 1,
      confidence: 1,
      turn: "end",
    };
    await fire("transcript_final", { segment });
    expect(sent).toHaveLength(1);
    expect(sent[0].agent?.mode).toBe("autonomous");
    expect(stream().phase).toBe("idle");
    await fire("transcript_final", { segment: { ...segment } });
    expect(sent.map((x) => x.agent?.mode)).toEqual(["autonomous"]);
  });
  it("a correction to a final segment is distinct from retransmitting an old revision", async () => {
    await mountOverlay(true);
    const segment = { id: "same", speaker: "Them", is_final: true, text: "Which branch?", timestamp_ms: 1, confidence: 1, turn: "end" };
    await fire("transcript_final", { segment });
    await startAnswer(sent[0].requestId, "Assist", "First answer");
    await endAnswer(sent[0].requestId);
    await fire("transcript_final", { segment: { ...segment, text: "Which file?" } });
    await startAnswer(sent[1].requestId, "Assist", "Second answer");
    await endAnswer(sent[1].requestId);
    await fire("transcript_final", { segment: { ...segment, text: "WHICH branch?!" } });
    expect(sent).toHaveLength(2);
  });

  it("real question_detected allows Interview preemption", async () => {
    useLiveAgent.setState({ access: null });
    vi.useFakeTimers();
    await mountOverlay(true);
    await fire("question_detected", {
      text: "Расскажите о вашем последнем проекте",
      timestamp_ms: 2,
      source: "Them",
      confidence: 0.85,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1550);
      await inTurn(() => {});
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].mode).toBe("Assist");
    await startAnswer(sent[0].requestId, "Assist", "");
    const recap = screen.getByRole("button", { name: /^Recap/ }) as HTMLButtonElement;
    expect({ automatic: autoAnswerRunning(), blocked: recap.disabled }).toEqual({
      automatic: true,
      blocked: false,
    });
  });
  it("error event should leave access to earlier answers", async () => {
    await runYourAction("AskQuestion", "First", [frame]);
    finish("First answer");
    stream().pinResponse(stream().currentId!);
    await mountOverlay();
    await act(async () => {
      await runYourAction("AskQuestion", "Second");
    });
    await startAnswer(sent[1].requestId, "AskQuestion", "");
    await fire("llm_stream_error", {
      meeting_id: "m1",
      request_id: sent[1].requestId,
      message: "No response",
    });
    expect(screen.getByText("No response")).toBeTruthy();
    expect(stream().pinnedResponses).toHaveLength(1);
    expect(screen.queryByRole("tablist")).toBeTruthy();
    const pin = stream().pinnedResponses[0];
    act(() => stream().setResponseTab(`pinned-${pin.id}`));
    expect(screen.getByText("First answer")).toBeTruthy();
    await act(async () => { await runYourAction("WhatToSay"); });
    expect(sent[2].images).toEqual([frame]);
  });

  it("a fresh Assist does not wait for a cancelled picker and rejects its late pixels", async () => {
    let release!: (value: typeof frame[]) => void;
    const held = new Promise<typeof frame[]>((resolve) => { release = resolve; });
    let first = true;
    mockIPC((cmd, args) => {
      if (cmd === "cancel_generation") return true;
      if (cmd === "capture_assist_source") {
        if (first) { first = false; return held; }
        return [changed];
      }
      if (cmd === "generate_assist") sent.push(args as typeof sent[number]);
    }, { shouldMockEvents: true });
    useMeetingStore.setState({ assistSource: {
      kind: "window", window: { id: "1", title: "Code", app: "IDE", group: "g", minimized: false },
    } });
    const early = runYourAction("Assist").then(() => true, () => false);
    expect(stream().phase).toBe("sending");
    await stopActiveAction("Assist");
    await runYourAction("Assist");
    expect(sent[0].images).toEqual([changed]);
    release([frame]);
    expect(await early).toBe(false);
    expect(sent).toHaveLength(1);
    expect(stream().pendingRequestId).toBe(sent[0].requestId);
  });

  it("a request in B can dispatch while meeting A still awaits capture", async () => {
    let ready!: () => void;
    const held = new Promise<void>((r) => {
      ready = r;
    });
    let entered!: () => void;
    const seen = new Promise<void>((r) => {
      entered = r;
    });
    mockIPC(
      async (cmd, args) => {
        if (cmd === "capture_assist_source") {
          entered();
          await held;
          return [frame];
        }
        if (cmd === "generate_assist") sent.push(args as (typeof sent)[number]);
      },
      { shouldMockEvents: true },
    );
    useMeetingStore.setState({
      assistSource: {
        kind: "window",
        window: { id: "1", title: "Test", app: "IDE", group: "g", minimized: false },
      },
    });
    const a = runYourAction("Assist", "in A").catch(() => {});
    await seen;
    useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
    stream().resetForMeeting();
    useQuestionStore.getState().clear();
    useLiveAgent.setState({ access: null });
    const b = runYourAction("AskQuestion", "in B");
    try {
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 500 });
    } finally {
      ready();
      await a;
      await b;
    }
    expect(sent.map((x) => x.dialogue?.meetingId)).toEqual(["m2"]);
  });

  it("history frame selection survives an agent temporarily locking an open composer", async () => {
    await runYourAction("AskQuestion", "first", [frame, changed]);
    finish("first answer");
    render(<ModeButtons />);
    fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
    fireEvent.click(screen.getByLabelText("Remove image 1"));
    expect(screen.getByAltText("Attached image 1")).toHaveAttribute("src", "data:image/png;base64,Ag==");
    await act(async () => {
      const req = beginLiveRequest("Assist");
      const done = runUserAction("Assist", "Second topic?", { request: req });
      useQuestionStore
        .getState()
        .setAutoAnswer({
          requestId: req.id,
          segmentId: "new",
          question: "Second topic?",
          agent: true,
          early: false,
          done,
        });
      await done;
    });
    act(() => finish("second answer"));
    expect(screen.getByLabelText("Ask a question")).toBeDefined();
    await submitQuestion("What is on the right?");
    expect(sent[2].images).toEqual([changed]);
    expect(sent[2].dialogue?.turns[0].answer).toBe("first answer");
  });

  it("a withdrawn but already finished early answer stays out of the next request", async () => {
    useLiveAgent.setState({ access: null });
    await mountOverlay(true);
    const part = {
      id: "seg1",
      speaker: "Them",
      text: "Which library?",
      timestamp_ms: 10,
      turn: "eager_end",
      confidence: 1,
      is_final: false,
    };
    await fire("transcript_update", { segment: part });
    expect(sent).toHaveLength(1);
    expect(sent[0].dialogue).toEqual({ meetingId: "m1", turns: [] });
    await startAnswer(sent[0].requestId, "Assist", "First speculative answer");
    await endAnswer(sent[0].requestId);
    expect(stream().responseHistory[0].content).toBe("First speculative answer");
    await fire("transcript_update", { segment: { ...part, turn: "resumed", text: "Which library did you" } });
    expect(useQuestionStore.getState().autoAnswer).toBeNull();
    await fire("transcript_final", {
      segment: { ...part, turn: "end", text: "Which library did you remove?", is_final: true },
    });
    expect(sent).toHaveLength(2);
    expect(sent[1].dialogue?.turns.map((x) => x.answer)).not.toContain("First speculative answer");
  });
  it("explicit stop and then duplicated final sends the agent task just once", async () => {
    useLiveAgent.setState({
      access: {
        voice: false,
        request: {
          provider: "codex_cli",
          meetingId: "m1",
          mode: "autonomous",
          permission: "inherit",
          folder: null,
        },
      },
    });
    let complete!: () => void;
    const held = new Promise<void>((r) => {
      complete = r;
    });
    mockIPC(
      (cmd, args) => {
        if (cmd === "generate_assist") {
          sent.push(args as (typeof sent)[number]);
          return held;
        }
        if (cmd === "get_agent_sessions" || cmd === "list_assist_windows" || cmd === "list_assist_screens")
          return [];
      },
      { shouldMockEvents: true },
    );
    await mountOverlay(true);
    const segment = {
      id: "s1",
      speaker: "Them",
      is_final: true,
      text: "Will you update the report?",
      timestamp_ms: 1,
      confidence: 1,
      turn: "end",
    };
    await fire("transcript_final", { segment });
    expect(sent).toHaveLength(1);
    await startAnswer(sent[0].requestId, "Assist", "");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Assist$/, pressed: true }));
    });
    await endAnswer(sent[0].requestId, true);
    await act(async () => {
      complete();
      await held;
    });
    expect(stream().phase).toBe("idle");
    await fire("transcript_final", { segment: { ...segment } });
    expect(sent.map((x) => x.agent?.mode)).toEqual(["autonomous"]);
  });
  it("explicit cancellation before first token retains text in Ask", async () => {
    let complete!: () => void;
    const held = new Promise<void>((r) => {
      complete = r;
    });
    mockIPC(
      (cmd, args) => {
        if (cmd === "generate_assist") {
          sent.push(args as (typeof sent)[number]);
          return held;
        }
        if (cmd === "get_agent_sessions" || cmd === "list_assist_windows" || cmd === "list_assist_screens")
          return [];
      },
      { shouldMockEvents: true },
    );
    await mountOverlay();
    fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
    await submitQuestion("Which project?");
    expect(sent).toHaveLength(1);
    await startAnswer(sent[0].requestId, "AskQuestion", "");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Ask/, pressed: true }));
    });
    await endAnswer(sent[0].requestId, true);
    await act(async () => {
      complete();
      await held;
    });
    expect(stream().phase).toBe("idle");
    fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
    expect(screen.getByLabelText("Ask a question")).toHaveValue("Which project?");
  });
  it("actual quiet GigaAM duplicate does not re-run after a provider error", async () => {
    vi.useFakeTimers();
    mockIPC(
      (cmd, args) => {
        if (cmd === "generate_assist") {
          sent.push(args as (typeof sent)[number]);
          throw new Error("Provider unavailable");
        }
        if (cmd === "get_agent_sessions" || cmd === "list_assist_windows" || cmd === "list_assist_screens")
          return [];
      },
      { shouldMockEvents: true },
    );
    await mountOverlay(true);
    const segment = {
      id: "segm",
      speaker: "Them" as const,
      is_final: true,
      text: "Где находится этот проект?",
      timestamp_ms: 13,
      confidence: 1,
    };
    for (let step = 0; step < 2; step++) {
      await act(async () => {
        useTranscriptStore.setState({ segments: [{ ...segment }] });
      });
      await fire("transcript_final", { segment });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1700);
        await inTurn(() => {});
      });
    }
    expect(sent).toHaveLength(1);
  });
});
