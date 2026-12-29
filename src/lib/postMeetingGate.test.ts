import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { BOTH_WINDOWS_TIMEOUT_MS, createEndedGate } from "./postMeetingGate";

let ready: Mock<(meetingId: string) => void>;
beforeEach(() => {
  vi.useFakeTimers();
  ready = vi.fn<(meetingId: string) => void>();
});
afterEach(() => vi.useRealTimers());

describe("the after-meeting gate", () => {
  it("starts at once for a meeting ended in one window alone", () => {
    const gate = createEndedGate(ready);
    gate.handle({ window: "overlay", meetingId: "m1" });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith("m1");
  });

  it("waits for the second window when every window ends the meeting", () => {
    const gate = createEndedGate(ready);
    gate.handle({ window: "launcher", meetingId: "m1", everyWindow: true });
    expect(ready).not.toHaveBeenCalled();
    gate.handle({ window: "overlay", idleFor: "m1", everyWindow: true });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith("m1");
    // nothing left over for a timer to release again
    vi.advanceTimersByTime(BOTH_WINDOWS_TIMEOUT_MS * 2);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it("does not care which window reports first, or which one knows the meeting", () => {
    const gate = createEndedGate(ready);
    gate.handle({ window: "overlay", idleFor: "m1", everyWindow: true });
    expect(ready).not.toHaveBeenCalled();
    gate.handle({ window: "launcher", meetingId: "m1", everyWindow: true });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenLastCalledWith("m1");

    gate.handle({ window: "launcher", meetingId: "m2", everyWindow: true });
    gate.handle({ window: "overlay", meetingId: "m2", everyWindow: true });
    expect(ready).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenLastCalledWith("m2");
  });

  it("joins interleaved reports only by meeting and ignores anonymous, duplicate and late reports", () => {
    const gate = createEndedGate(ready);
    const send = (window: string, meetingId?: string) => gate.handle({ window, meetingId, everyWindow: true });
    send("launcher", "A");
    send("overlay");
    send("overlay", "B");
    send("overlay", "B");
    expect(ready).not.toHaveBeenCalled();
    send("launcher", "B");
    send("overlay", "A");
    send("overlay", "B");
    vi.advanceTimersByTime(BOTH_WINDOWS_TIMEOUT_MS * 2);
    expect(ready.mock.calls).toEqual([["B"], ["A"]]);
  });

  it("goes on after the timeout when the other window never reports", () => {
    const gate = createEndedGate(ready);
    gate.handle({ window: "launcher", meetingId: "m1", everyWindow: true });
    vi.advanceTimersByTime(BOTH_WINDOWS_TIMEOUT_MS - 1);
    expect(ready).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith("m1");
  });

  it("forgets a lone idle acknowledgement without inventing a meeting", () => {
    const gate = createEndedGate(ready);
    gate.handle({ window: "overlay", idleFor: "m1", everyWindow: true });
    vi.advanceTimersByTime(BOTH_WINDOWS_TIMEOUT_MS);
    expect(ready).not.toHaveBeenCalled();
    gate.handle({ window: "launcher", meetingId: "m1", everyWindow: true });
    expect(ready).not.toHaveBeenCalled(); // the overlay's old report does not count
  });

  it("ignores a demo ending, and stops waiting when disposed", () => {
    const gate = createEndedGate(ready);
    gate.handle({ window: "launcher" });
    gate.handle({ window: "launcher", meetingId: "m1", everyWindow: true });
    gate.dispose();
    vi.advanceTimersByTime(BOTH_WINDOWS_TIMEOUT_MS * 2);
    expect(ready).not.toHaveBeenCalled();
  });
});
