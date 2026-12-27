import { useMeetingStore } from "../stores/meetingStore";
import type { StreamIdentity } from "./types";
import { useQuestionStore } from "../stores/questionStore";
import { useStreamStore } from "../stores/streamStore";

type Outcome =
  | { kind: "complete" | "cancelled"; latencyMs: number; firstTokenMs?: number | null }
  | { kind: "failed"; message: string };

/** The command reply and stream events may arrive in either order. Only
 * the matching request owns the buffer and the pending question revision. */
export function settleLiveRequest(id: string, outcome: Outcome) {
  const stream = useStreamStore.getState();
  let answered = false;
  if (stream.isRunning(id)) {
    if (stream.pendingRequestId === id) {
      stream.discardRequest(id);
      stream.clearPending(id);
    } else if (outcome.kind === "failed") {
      stream.discardRequest(id);
      stream.setError(outcome.message);
    } else {
      stream.endStream(outcome.latencyMs, outcome.kind === "cancelled", outcome.firstTokenMs);
      answered = outcome.kind === "complete" && useStreamStore.getState().currentId !== null;
    }
  } else {
    stream.turns.reject(id);
  }
  useQuestionStore.getState().settleRequest(id, answered);
}

type Owned = StreamIdentity & { request_id: string };

/** Each subscriber consumes its own copy of the native stream. A stop can
 * arrive before start while a provider prepares the prompt. It is final. */
export function liveStreamFor(meetingId: string) {
  const finished = new Set<string>();
  let disposed = false;
  const current = () => !disposed && useMeetingStore.getState().activeMeeting?.id === meetingId;
  const accepts = (event: StreamIdentity): event is Owned =>
    current() && event.meeting_id === meetingId && !!event.request_id && !finished.has(event.request_id);
  const finish = (event: StreamIdentity): event is Owned => {
    if (!accepts(event)) return false;
    finished.add(event.request_id);
    return true;
  };
  return { current, accepts, finish, dispose: () => { disposed = true; } };
}
