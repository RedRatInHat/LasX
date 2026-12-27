import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inTurn, runYourAction, stopAutoAnswer } from "../lib/autoAnswer";
import { ASK_TOGGLE_EVENT } from "../lib/hotkeys";
import { deliverScreenshot } from "../lib/screenCapture";
import { useQuestionStore } from "../stores/questionStore";
import { beginLiveRequest } from "../lib/liveRequest";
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
const capture = vi.fn(() => [frame]);
const sent: { mode: IntelligenceMode; requestId: string; dialogue?: LiveDialogue; images?: typeof frame[] }[] = [];
const stream = useStreamStore.getState;
const oldProvider = useConfigStore.getState().llmProvider;

beforeEach(() => {
  mockWindows("overlay");
  mockIPC((cmd, args) => {
    if (cmd === "list_assist_windows" || cmd === "list_assist_screens") return [];
    if (cmd === "capture_assist_source") return capture();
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
  clearMocks();
});

function finish(text: string) {
  const { mode, requestId } = sent[sent.length - 1];
  stream().startStream(mode, "model", "Codex", { requestId });
  stream().appendToken(text);
  stream().endStream(20);
}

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
  expect(sent[2]).not.toHaveProperty("images");
  expect(JSON.stringify(sent[2])).not.toContain(frame.data);
  expect(capture).toHaveBeenCalledTimes(1);

  act(() => finish("One value."));
  fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
  expect(screen.getByText("From history")).toBeInTheDocument();
  expect(screen.getByAltText("Attached image 1")).toHaveAttribute("src", "data:image/png;base64,AQ==");
  await submitQuestion("What else is at the top of the screenshot?");
  expect(sent[3]).toMatchObject({ mode: "AskQuestion", images: [frame], dialogue: { imageProvider: "codex_cli" } });
  expect(sent[3].dialogue?.turns[0].answer).toBe("One value.");
  expect(sent[3].dialogue?.turns[2].answer).toBe("The variant stores one value.");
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
    if (cmd === "cancel_generation") stream().endStream(5);
    if (cmd === "generate_assist") sent.push(args as typeof sent[number]);
  }, { shouldMockEvents: true });
}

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
  expect(sent[2].images).toBeUndefined();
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
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Screen for Assist/ })); });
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
