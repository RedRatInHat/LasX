import { inTurn, runYourAction } from "./autoAnswer";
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
