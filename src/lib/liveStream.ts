import { useQuestionStore } from "../stores/questionStore";
import { useMeetingStore } from "../stores/meetingStore";
import { useStreamStore } from "../stores/streamStore";
import { cancelGeneration } from "./ipc";
import type { StreamIdentity } from "./types";

type Owned = StreamIdentity & { request_id: string };

/** Each subscriber consumes its own copy of the native stream. A stop can
 * arrive before start while a provider prepares the prompt. It is final. */
export function liveStreamFor(meetingId: string) {
  const finished = useStreamStore.getState().settled;
  let disposed = false;
  const current = () => !disposed && finished === useStreamStore.getState().settled && useMeetingStore.getState().activeMeeting?.id === meetingId;
  const accepts = (event: StreamIdentity): event is Owned =>
    current() && event.meeting_id === meetingId && !!event.request_id && !finished.has(event.request_id);
  const finish = (event: StreamIdentity): event is Owned => {
    if (!accepts(event)) return false;
    return true;
  };
  return { current, accepts, finish, dispose: () => { disposed = true; } };
}

type Outcome =
  | { kind: "complete" | "cancelled"; latencyMs: number }
  | { kind: "failed"; message: string };

/** Both the command and the events can finish first, even before a start. */
export function settleLiveRequest(id: string, outcome: Outcome) {
  const state = useStreamStore.getState();
  if (state.settled.has(id)) return;
  state.settled.add(id);
  const answered = () => useStreamStore.getState().currentId === id;
  if (!state.isRunning(id)) {
    useQuestionStore.getState().settleRequest(id, false);
    return;
  }
  if (state.pendingRequestId === id) {
    state.clearPending(id);
  } else if (outcome.kind === "failed") {
    state.setError(outcome.message);
  } else {
    if (outcome.kind === "cancelled") state.discardRequest(id);
    state.endStream(outcome.latencyMs);
  }
  if (state.settled === useStreamStore.getState().settled) {
    useQuestionStore.getState().settleRequest(id, outcome.kind === "complete" && answered());
  }
}

/** Do not optimistically discard a successful completion that already won. */
export async function stopLiveRequest(requestId?: string) {
  const state = useStreamStore.getState();
  const id = requestId ?? state.pendingRequestId ?? state.streamRequestId;
  const owner = useMeetingStore.getState().activeMeeting?.id;
  if (!id || !state.isRunning(id)) return false;
  const stopped = await (owner ? cancelGeneration(id, owner) : cancelGeneration(id));
  if (stopped && owner === useMeetingStore.getState().activeMeeting?.id
      && state.settled === useStreamStore.getState().settled) {
    settleLiveRequest(id, { kind: "cancelled", latencyMs: 0 });
  }
  return stopped;
}
