import { inTurn, runYourAction } from "./autoAnswer";
import { act, renderHook } from "@testing-library/react";
import { useAskImages } from "../overlay/AskImages";
import { useConfigStore } from "../stores/configStore";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GenerateAssistOptions, Meeting } from "./types";
import { useMeetingStore } from "../stores/meetingStore";
import { useStreamStore } from "../stores/streamStore";
import { runUserAction } from "./userAction";
import { selectLiveHistory } from "./liveDialogue";

const sent = vi.hoisted(() => vi.fn(async (_mode: string, _question?: string, _options?: GenerateAssistOptions) => {}));
vi.mock("./ipc", async importOriginal => ({ ...await importOriginal<typeof import("./ipc")>(), generateAssist: sent }));

const stream = useStreamStore.getState;
const open = (id: string) => useMeetingStore.getState().setActiveMeeting({ id } as Meeting);
function answer(id: string, question: string, content: string) {
  stream().setPending("Assist", id, undefined, undefined, { question });
  stream().startStream("Assist", "model", "provider", { requestId: id });
  stream().appendToken(content);
  stream().endStream(10);
}

beforeEach(() => {
  open("a");
  answer("code", "How does it work?", "Use a variant");
  answer("other", "Where?", "Other topic");
  stream().setResponseTab("resp-code");
});
afterEach(() => { useMeetingStore.getState().setActiveMeeting(null); sent.mockClear(); });

it.each(["WhatToSay", "Shorten", "FollowUp", "AskQuestion", "Assist"])(
  "%s quotes the displayed branch even after the panel switches", async mode => {
    const response = runUserAction(mode, "Next?");
    stream().setResponseTab("current");
    await response;
    expect(sent.mock.calls[0][2]?.dialogue).toEqual({
      meetingId: "a", subjectId: "code",
      turns: [{ requestId: "code", question: "How does it work?", answer: "Use a variant" }],
    });
    expect(stream().requestOrigin?.parentId).toBe("code");
  },
);

it("does not change the automatic subject while browsing, or borrow it for selected lines", () => {
  expect(selectLiveHistory("Assist", true)?.subjectId).toBe("other");
  expect(selectLiveHistory("Assist", false, true)?.turns).toEqual([]);
  expect(selectLiveHistory("Recap")?.turns).toEqual([]);
  open("b");
  expect(selectLiveHistory("AskQuestion")).toEqual({ meetingId: "b", turns: [] });
});

it("captures the selected subject before a delayed decision yields the queue", async () => {
  let unblock!: () => void;
  const busy = inTurn(() => new Promise<void>(resolve => { unblock = resolve; }));
  const answer = runYourAction("Shorten");
  stream().setResponseTab("current");
  unblock();
  await busy;
  await answer;
  expect(sent.mock.calls[0][2]?.dialogue?.subjectId).toBe("code");
});

it("a queued follow-up cannot be submitted in a new meeting", async () => {
  let unblock!: () => void;
  const busy = inTurn(() => new Promise<void>(resolve => { unblock = resolve; }));
  const answer = runYourAction("WhatToSay");
  open("b");
  unblock();
  await busy;
  await answer;
  expect(sent).not.toHaveBeenCalled();
});

it("follows at most four ancestors and only one for an answer transformation", () => {
  stream().setResponseTab("current");
  for (let i = 0; i < 8; i++) answer(String(i), "Q", String(i));
  expect(selectLiveHistory("AskQuestion")?.turns.map(t => t.answer)).toEqual(["7", "6", "5", "4"]);
  expect(selectLiveHistory("Shorten")?.turns.map(t => t.answer)).toEqual(["7"]);
});

function frame() {
  useConfigStore.setState({ llmProvider: "claude_cli" });
  const image = { media_type: "image/png", data: "YWJj" };
  const snapshot = { provider: "claude_cli", images: [image] };
  stream().setPending("AskQuestion", "frame", undefined, undefined, { snapshot });
  stream().startStream("AskQuestion", "model", "provider", { requestId: "frame" });
  stream().appendToken("The original image");
  stream().endStream(10);
  stream().setResponseTab("resp-frame");
  return image;
}

it.each(["WhatToSay", "Shorten", "FollowUp"])("sends the original evidence once for %s", async mode => {
  const image = frame();
  await runYourAction(mode);
  const options = sent.mock.calls[0][2]!;
  expect(options.images).toEqual([image]);
  expect(options.dialogue?.imageProvider).toBe("claude_cli");
  expect(JSON.stringify(options.dialogue)).not.toContain(image.data);
});

it("keeps Ask attached to the displayed card and respects removal for that draft", async () => {
  const original = frame();
  const { result, unmount } = renderHook(() => useAskImages(true, true));
  expect(result.current.images).toEqual([original]);
  act(() => { stream().setResponseTab("resp-other"); result.current.remove(0); });
  const { history, fromHistory, images } = result.current;
  expect(images).toEqual([]);
  expect(fromHistory).toBe(false);
  await runYourAction("AskQuestion", "Why?", images, undefined, { history: history!, fromHistory });
  const options = sent.mock.calls[0][2]!;
  expect(options.images).toBeUndefined();
  expect(options.dialogue?.imageProvider).toBeUndefined();
  expect(options.dialogue?.subjectId).toBe("frame");
  unmount();
});

it("rejects stale providers and meetings even for an open Ask draft", async () => {
  const image = frame();
  const history = selectLiveHistory("AskQuestion")!;
  const send = () => runYourAction("AskQuestion", "Where?", [image], undefined, { history, fromHistory: true });
  useConfigStore.setState({ llmProvider: "opencode_cli" });
  await expect(send()).rejects.toThrow();
  useConfigStore.setState({ llmProvider: "claude_cli" });
  open("b");
  await expect(send()).rejects.toThrow();
  expect(sent).not.toHaveBeenCalled();
});

it("a new frame replaces the previous one, with no inheritance for automatic or scoped questions", async () => {
  frame();
  expect(selectLiveHistory("Assist", true)?.snapshot).toBeUndefined();
  expect(selectLiveHistory("AskQuestion", false, true)?.snapshot).toBeUndefined();
  const image = { media_type: "image/png", data: "bmV3" };
  await runYourAction("AskQuestion", "Where?", [image]);
  expect(sent.mock.calls[0][2]?.images).toEqual([image]);
  expect(sent.mock.calls[0][2]?.dialogue?.imageProvider).toBeUndefined();
  expect(stream().requestOrigin?.snapshot?.images).toEqual([image]);
});
