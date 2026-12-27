import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (payload: unknown) => void;
const { handlers, register } = vi.hoisted(() => {
  const handlers: Record<string, Handler> = {};
  const register = (name: string) => (handler: Handler) => {
    const owned: Handler = (event) => handler({ meeting_id: "m1", ...(event as object) });
    handlers[name] = owned;
    return Promise.resolve(() => {
      if (handlers[name] === owned) delete handlers[name];
    });
  };
  return { handlers, register };
});

vi.mock("../lib/events", () => ({
  onStreamStart: register("start"),
  onStreamToken: register("token"),
  onStreamEnd: register("end"),
  onStreamSources: register("sources"),
  onStreamActivity: register("activity"),
  onStreamError: register("error"),
  onStreamThinking: register("thinking"),
}));

import { useStreamBuffer } from "./useStreamBuffer";
import { requestClock, useStreamStore } from "../stores/streamStore";
import { useQuestionStore } from "../stores/questionStore";
import { useMeetingStore } from "../stores/meetingStore";
import type { Meeting } from "../lib/types";

const start = (mode: string, request_id: string) =>
  handlers.start({ mode, model: "m", provider: "p", request_id });

describe("useStreamBuffer", () => {
  it("a late start after cancellation cannot steal the next meeting's pending request", async () => {
    const stream = useStreamStore.getState;
    stream().resetForMeeting();
    useMeetingStore.getState().setActiveMeeting({ id: "first" } as Meeting);
    const hook = renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.end).toBeDefined());
    act(() => handlers.end({ meeting_id: "first", request_id: "A", cancelled: true }));
    hook.unmount();
    await act(async () => {});
    stream().resetForMeeting();
    useMeetingStore.getState().setActiveMeeting({ id: "second" } as Meeting);
    renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.end).toBeDefined());
    try {
      act(() => {
        stream().setPending("AskQuestion", "B", undefined, undefined, { meetingId: "second" });
        handlers.start({ mode: "Assist", meeting_id: "first", request_id: "A" });
      });
      expect(stream().pendingRequestId).toBe("B");
      act(() => {
        handlers.start({ mode: "AskQuestion", meeting_id: "second", request_id: "B" });
        handlers.token({ meeting_id: "second", request_id: "B", token: "B answer" });
        handlers.end({ meeting_id: "second", request_id: "B", latency_ms: 50 });
      });
      expect(stream().responseHistory[0].origin?.meetingId).toBe("second");
    } finally {
      useMeetingStore.getState().setActiveMeeting(null);
    }
  });

  beforeEach(() => {
    useMeetingStore.setState({ activeMeeting: { id: "m1" } as Meeting });
    useQuestionStore.getState().clear();
    useStreamStore.getState().resetForMeeting();
  });

  it("rejects unowned, duplicate and terminal starts even within one meeting", async () => {
    renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.end).toBeDefined());
    act(() => {
      handlers.start({ mode: "Assist", request_id: "unowned", meeting_id: null });
      handlers.end({ request_id: "gone", cancelled: true });
      start("Assist", "gone");
    });
    expect(useStreamStore.getState().isStreaming).toBe(false);
    act(() => {
      start("Assist", "mine");
      handlers.token({ request_id: "mine", token: "kept" });
      start("Assist", "mine");
      handlers.token({ request_id: "mine", meeting_id: "other", token: "wrong" });
      handlers.error({ request_id: "mine", meeting_id: "other", message: "wrong" });
      handlers.end({ request_id: "mine", latency_ms: 4 });
      start("Assist", "mine");
    });
    expect(useStreamStore.getState().isStreaming).toBe(false);
    expect(useStreamStore.getState().responseHistory.map((r) => r.content)).toEqual(["kept"]);
  });

  it.each([
    ["complete", "answer", true],
    ["complete", "   ", false],
    ["cancelled", "partial", false],
    ["failed", "", false],
  ] as const)("settles the card and history on %s with %j", async (kind, token, success) => {
    renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.end).toBeDefined());
    const question = useQuestionStore.getState;
    act(() => {
      question().beginAnswer({ text: "Why?", source: "Them", timestamp_ms: 1, confidence: 1 }, "s", "r");
      start("Assist", "r");
      handlers.token({ request_id: "r", token });
    });
    expect(question().questions[0].assisted).toBe(false);
    act(() => {
      if (kind === "failed") handlers.error({ request_id: "r", message: "failed" });
      else handlers.end({ request_id: "r", latency_ms: 20, cancelled: kind === "cancelled" });
      handlers.error({ request_id: "r", message: "late" });
    });
    expect(question().questions[0]).toMatchObject({ assisted: success, heldBack: !success });
    expect(question().questions[0].pendingId).toBeUndefined();
    expect(useStreamStore.getState().responseHistory).toHaveLength(success ? 1 : 0);
  });

  it("commits exactly once across all orderings of start, token, end, cancel and failure", () => {
    const stream = useStreamStore.getState;
    const question = useQuestionStore.getState;
    const permutations = (left: string[]): string[][] => !left.length ? [[]] :
      left.flatMap((item, index) => permutations(left.filter((_, i) => i !== index)).map(rest => [item, ...rest]));
    const orders = permutations(["start", "token", "ok", "stop", "fail"]);
    expect(orders).toHaveLength(120);
    const hook = renderHook(() => useStreamBuffer());
    try {
      for (const [index, order] of orders.entries()) {
        const id = String(index);
        const event = { request_id: id, latency_ms: 10, token: "valid", mode: "Assist", message: "failure" };
        act(() => {
          stream().resetForMeeting();
          question().clear();
          stream().setPending("Assist", id, undefined, undefined, { meetingId: "m1" });
          question().beginAnswer({ text: "Why?", source: "Them", timestamp_ms: 1, confidence: 1 }, "s", id);
          for (const step of order) {
            // An old window can send the same request id from a different meeting.
            handlers.end({ ...event, meeting_id: "elsewhere", cancelled: true });
            handlers.token({ ...event, meeting_id: "elsewhere", token: "foreign" });
            if (step === "ok" || step === "stop") handlers.end({ ...event, cancelled: step === "stop" });
            else handlers[step === "fail" ? "error" : step](event);
          }
        });
        // Independent oracle: a complete response needs a start and a token
        // before the first terminal. Nothing after that terminal can change it.
        const expected = order.slice(0, 3).join() === "start,token,ok";
        expect(stream().responseHistory.map(row => row.content), order.join()).toEqual(expected ? ["valid"] : []);
        expect(stream().isRunning(id)).toBe(false);
        expect(stream().canStart(id)).toBe(false);
        expect(question().questions[0].assisted).toBe(expected);
        expect(question().questions[0].pendingId).toBeUndefined();
      }
    } finally {
      hook.unmount();
    }
  });

  it("shows only the stream whose start it accepted", async () => {
    renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.end).toBeDefined());

    act(() => {
      start("Assist", "live");
      handlers.token({ token: "Hello", request_id: "live" });
      handlers.token({ token: " leaked", request_id: "someone-else" });
      handlers.end({ total_tokens: 1, latency_ms: 5, request_id: "live" });
    });

    const state = useStreamStore.getState();
    expect(state.isStreaming).toBe(false);
    expect(state.responseHistory[0]?.content).toBe("Hello");
  });

  it("shows thinking until the first words of its own stream", async () => {
    useStreamStore.getState().resetForMeeting();
    renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.thinking).toBeDefined());

    act(() => {
      start("Assist", "live");
      handlers.thinking({ request_id: "someone-else" });
    });
    expect(useStreamStore.getState().phase).toBe("waiting");

    act(() => handlers.thinking({ request_id: "live" }));
    expect(useStreamStore.getState().phase).toBe("thinking");
  });

  it("carries the start details into the store and records the click time per mode", async () => {
    useStreamStore.getState().resetForMeeting();
    renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.end).toBeDefined());

    act(() => {
      useStreamStore.getState().setPending("FollowUp", "r1");
    });
    const clickedAt = useStreamStore.getState().requestStartedAt;
    act(() => {
      handlers.start({
        mode: "FollowUp",
        model: "haiku",
        provider: "Claude CLI",
        request_id: "r1",
        scope_label: "Last 5 min",
        transcript_segments_count: 0,
        session_key: "live:m:fast",
      });
    });

    const state = useStreamStore.getState();
    expect(state.phase).toBe("waiting");
    expect(state.streamMeta).toMatchObject({ scopeLabel: "Last 5 min", newLines: 0, sessionKey: "live:m:fast" });
    expect(requestClock(state)().anyAt).toBeNull();
    act(() => {
      handlers.token({ token: "done", request_id: "r1" });
      handlers.end({ request_id: "r1", latency_ms: 10 });
    });
    const clock = requestClock(useStreamStore.getState())();
    expect(clock.byMode.FollowUp).toBe(clickedAt);
    expect(clock.anyAt).toBe(clickedAt);
  });

  it("ignores past-meeting generations and their errors", async () => {
    renderHook(() => useStreamBuffer());
    await waitFor(() => expect(handlers.end).toBeDefined());

    act(() => {
      start("MeetingSummary", "past");
      handlers.token({ token: "summary", request_id: "past" });
      handlers.error({ message: "boom", request_id: "past" });
    });

    const state = useStreamStore.getState();
    expect(state.isStreaming).toBe(false);
    expect(state.currentContent).toBe("");
    expect(state.error).toBeNull();
    expect(requestClock(state)().byMode.MeetingSummary).toBeUndefined();
  });
});
