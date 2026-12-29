// When the after-meeting work may start. A meeting ended in every window (the
// tray's Stop, an update restart) is saved in two places: the overlay holds
// speakers, bookmarks and action items, the launcher the rest. The summary has to
// read what both saved, so it waits for both windows to report, with a timeout
// so one silent window never leaves the meeting without its summary. A meeting
// ended in one window alone (the End button) starts as soon as that window reports.
import type { WindowMeetingEndedEvent } from "./types";

/** The windows that report when a meeting is ended in every window. */
export const MEETING_END_WINDOWS: readonly string[] = ["launcher", "overlay"];
/** Longest wait for the second window before going on with what is saved. */
export const BOTH_WINDOWS_TIMEOUT_MS = 10_000;

export interface EndedGate {
  handle: (event: WindowMeetingEndedEvent) => void;
  /** Drop timers and anything still waiting (unmount). */
  dispose: () => void;
}

/** Calls `ready(meetingId)` once per ended meeting, when its windows have reported (or the wait ran out). */
export function createEndedGate(
  ready: (meetingId: string) => void,
  { onSaved, timeoutMs = BOTH_WINDOWS_TIMEOUT_MS, windows = MEETING_END_WINDOWS }: {
    onSaved?: (id: string) => void;
    timeoutMs?: number;
    windows?: readonly string[];
  } = {},
): EndedGate {
  const waiting = new Map<string, {
    missing: Set<string>;
    timer: ReturnType<typeof setTimeout>;
    saved: boolean;
  }>();
  const released = new Set<string>();
  const release = (id: string) => {
    const entry = waiting.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    waiting.delete(id);
    if (!entry.saved) return;
    released.add(id);
    ready(id);
  };

  return {
    handle(event) {
      const id = event.meetingId ?? event.idleFor;
      if (!id || released.has(id) || !windows.includes(event.window)) return;
      let entry = waiting.get(id);
      if (!entry) {
        entry = { missing: new Set(windows), saved: false, timer: setTimeout(() => release(id), timeoutMs) };
        waiting.set(id, entry);
      }
      entry.missing.delete(event.window);
      if (!entry.saved && event.meetingId) {
        entry.saved = true;
        onSaved?.(id);
      }
      if (!event.everyWindow || entry.missing.size === 0) release(id);
    },
    dispose() {
      for (const entry of waiting.values()) clearTimeout(entry.timer);
      waiting.clear();
      released.clear();
    },
  };
}
