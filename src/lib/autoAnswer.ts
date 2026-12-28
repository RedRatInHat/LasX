// Auto-Answer on a provider's own turn detection (Cartesia, Deepgram Flux),
// and the rules for which automatic answer may be stopped:
// - an answer you asked for (a click or a shortcut) stops a running automatic one;
// - an automatic answer never stops yours;
// - an automatic answer to an incomplete question gives way to the
//   complete one.
// Stopped automatic answers aren't kept. Logs carry counts and timings only.

import { cancelGeneration } from "./ipc";
import { settleLiveRequest } from "./liveStream";
import { logToFile } from "./logger";
import { runUserAction } from "./userAction";
import { captureForRequest } from "./assistCapture";
import type { ImageAttachment, SelectionAbout, TurnSignal } from "./types";
import { useQuestionStore, sameQuestion, type AutoAnswerRef } from "../stores/questionStore";
import { useStreamStore } from "../stores/streamStore";
import { useMeetingStore } from "../stores/meetingStore";
import { useConfigStore } from "../stores/configStore";
import { beginLiveRequest, LiveRequestError, type LiveRequest, type AskDraft } from "./liveRequest";
import { canAttachImages } from "./imageAttachments";
import { isBackendCode } from "./backendMessage";
import { targetsAnswer, usesDisplayedContext } from "./liveAgent";
import i18n from "../i18n";

/** Longest wait for a stopped answer to let go before the next one starts. */
export const RELEASE_WAIT_MS = 2000;

/** Is this what the backend answers when another answer is already running? (It sends the code, not the words.) */
export function isRefused(err: unknown): boolean {
  return isBackendCode(err, "ai.generationRunning");
}

export { sameQuestion, questionRevision } from "../stores/questionStore";

export type TurnStep =
  /** Answer `question` now; first stop the line's early answer when `replaces`. */
  | { kind: "answer"; question: string; early: boolean; replaces: boolean }
  /** The early answer was right: it stands. */
  | { kind: "confirm" }
  /** The early answer was a guess that didn't hold: stop it. */
  | { kind: "withdraw" }
  | { kind: "none" };

/**
 * What Auto-Answer does with a line from the other party that carries a turn
 * signal. `question` is the line's newest sentence when it looks like a
 * question, else null; `current` is the newest automatic answer.
 */
export function decideTurnStep(
  turn: TurnSignal,
  segmentId: string,
  question: string | null,
  current: AutoAnswerRef | null,
): TurnStep {
  // Only an early answer for this line can turn out to be premature.
  const early = current && current.early && current.segmentId === segmentId ? current : null;
  switch (turn) {
    case "eager_end":
      if (!question || sameQuestion(early?.question, question)) return { kind: "none" };
      return { kind: "answer", question, early: true, replaces: !!early };
    case "resumed":
      return early ? { kind: "withdraw" } : { kind: "none" };
    case "end":
      if (early) {
        if (sameQuestion(early.question, question)) return { kind: "confirm" };
        return question
          ? { kind: "answer", question, early: false, replaces: true }
          : { kind: "withdraw" };
      }
      if (!question) return current?.segmentId === segmentId ? { kind: "withdraw" } : { kind: "none" };
      // A repeated "done" for a question already answered.
      if (current?.segmentId === segmentId && sameQuestion(current.question, question)) return { kind: "none" };
      return { kind: "answer", question, early: false, replaces: false };
  }
}

/** Whether an answer (any) is being sent or streamed in this window. */
export function answerRunning(): boolean {
  const stream = useStreamStore.getState();
  return stream.isStreaming || stream.phase === "sending";
}

/** Stop exactly the generation the user selected. */
export async function stopLiveRequest(requestId: string, discard = false): Promise<void> {
  const stream = useStreamStore.getState();
  if (!stream.isRunning(requestId) || stream.stopping) return;
  useStreamStore.setState({ stopping: true });
  // Stopping blocks preparation, but a start or success already in transit
  // still belongs to this request. Only supersession can withdraw it outright.
  if (discard) stream.discardRequest(requestId);
  const owner = stream.requestOrigin?.meetingId ?? useMeetingStore.getState().activeMeeting?.id;
  try {
    const won = await (owner ? cancelGeneration(requestId, owner) : cancelGeneration(requestId));
    if (!won) return;
  } catch (error) {
    if (stream.turns === useStreamStore.getState().turns && stream.isRunning(requestId)) {
      useStreamStore.setState({ stopping: false });
    }
    throw error;
  }
  if (stream.turns !== useStreamStore.getState().turns) return;
  // The IPC acknowledgement and the stream-end event travel independently.
  // A late end is idempotent, including when the next request already started.
  settleLiveRequest(requestId, { kind: "cancelled", latencyMs: 0 });
}

export async function stopAutoAnswer(ref: AutoAnswerRef): Promise<void> {
  const stream = useStreamStore.getState();
  if (ref.preparing?.()) {
    stream.discardRequest(ref.requestId);
    stream.clearPending(ref.requestId);
    useQuestionStore.getState().settleRequest(ref.requestId, false);
    return;
  }
  // An agent may already have acted. Supersede the dialogue entry without
  // interrupting or replaying the action. Its command audit remains in the log.
  if (ref.agent && stream.isRunning(ref.requestId)) {
    stream.discardRequest(ref.requestId);
    return;
  }
  if (!stream.isRunning(ref.requestId)) {
    const dependant = stream.pendingRequestId ?? stream.streamRequestId;
    stream.discardRequest(ref.requestId);
    if (dependant && stream.turns.missingSubject(stream.requestOrigin)) {
      await stopLiveRequest(dependant, true);
    }
    return;
  }
  await stopLiveRequest(ref.requestId, true).catch(() => {});
  await Promise.race([ref.done, new Promise((resolve) => setTimeout(resolve, RELEASE_WAIT_MS))]);
}

/** Button and shortcut share the same toggle, including preparation and
 * voice-triggered agent tasks. A different action never stops this task. */
export function stopActiveAction(mode: string): Promise<void> | null {
  const stream = useStreamStore.getState();
  const id = stream.pendingRequestId ?? stream.streamRequestId;
  if (!id || stream.currentMode !== mode || !stream.isRunning(id)) return null;
  const stopped = stopLiveRequest(id);
  // A quick third press must be admitted only after the stop acknowledgement.
  void inTurn(() => stopped).catch(() => {});
  return stopped;
}

/** A live task must be stopped explicitly, even when started by Auto-Answer. */
export function autoAnswerRunning(): boolean {
  const ref = useQuestionStore.getState().autoAnswer;
  return !!ref && !ref.agent && useStreamStore.getState().isRunning(ref.requestId);
}

/** The same, for a component: an automatic answer doesn't lock your actions. */
export function useAutoAnswerRunning(): boolean {
  const requestId = useQuestionStore((s) => s.autoAnswer?.agent ? undefined : s.autoAnswer?.requestId);
  return useStreamStore((s) => requestId !== undefined && s.isRunning(requestId));
}

/** Before an answer you asked for: stop a running automatic one. */
export async function makeWayForYou(replacingQuestion?: string): Promise<void> {
  const store = useQuestionStore.getState();
  const ref = store.autoAnswer;
  if (!ref || ref.agent || !useStreamStore.getState().isRunning(ref.requestId)) return;
  store.releaseAnswer(ref);
  // Its answer is dropped, so the question goes back to a card to click.
  if (!sameQuestion(replacingQuestion, ref.question)) store.holdBack(ref.segmentId, ref.question);
  logAutoAnswer("stoppedForYou");
  await stopAutoAnswer(ref);
}

/**
 * An answer you asked for (a click or a shortcut). A running automatic answer
 * stops for it; an answer you asked for earlier doesn't, so this one is refused.
 * Settles with your answer, without holding up the Auto-Answer steps meanwhile.
 */
export function runYourAction(
  mode: string, question?: string, images?: ImageAttachment[], about?: SelectionAbout,
  draft?: AskDraft,
): Promise<void> {
  return submitManual(beginLiveRequest(mode, { manual: true, history: draft?.history }), question, images, about, draft?.fromHistory);
}

export function submitManual(
  request: LiveRequest, question?: string, images?: ImageAttachment[], about?: SelectionAbout,
  fromHistory = false,
): Promise<void> {
  const { mode, agent, history, provider } = request;
  // Voice Ask has no composer. An explicit list, including [], is authoritative.
  const reuse = usesDisplayedContext(mode) && !about && images === undefined &&
    history.snapshot?.provider === provider && canAttachImages(useConfigStore.getState(), request.tier);
  const attachments = reuse ? history.snapshot?.images : images;
  const needsAnswer = !about && targetsAnswer(mode) && !history.turns.length;
  // A queued transformation cannot acquire an unseen answer while waiting.
  const state = useStreamStore.getState();
  const incomplete = needsAnswer && (answerRunning() || !!state.currentContent || !!state.error || state.responseHistory.length > 0);
  return inTurn(async () => {
    request.validate(!!request.source || !!attachments?.length);
    // A transformation needs a stable subject before it displaces another
    // request. A completed history tab remains usable while a new answer runs.
    if (incomplete || (needsAnswer && answerRunning())) {
      throw new LiveRequestError(i18n.t(answerRunning() ? "backend:ai.generationRunning" : "backend:ai.chooseAnswer"));
    }
    if (autoAnswerRunning()) await makeWayForYou(agent && mode === "Assist" ? question : undefined);
    request.validate(!!request.source || !!attachments?.length);
    return { answer: dispatchLiveRequest(request, question, {
      ...(attachments?.length ? { images: attachments } : {}),
      ...(reuse || fromHistory ? { fromHistory: true } : {}),
      ...(about ? { about } : {}),
    }) };
  }).then(({ answer }) => answer);
}

/** Called inside the admission queue for both triggers. Reserve synchronously,
 * then let the queue advance while capture and generation are in flight. */
export async function dispatchLiveRequest(
  request: LiveRequest, question?: string,
  options: { images?: ImageAttachment[]; about?: SelectionAbout; fromHistory?: boolean; preview?: boolean } = {},
) {
  const { mode, id, sources, source } = request;
  const stream = useStreamStore.getState();
  const withImages = !!source || !!options.images?.length;
  try {
    // Quiet timers and provider turn signals share exactly one ownership
    // boundary. A later card supersedes preparation only until beforeInvoke.
    const access = request.admit(withImages, request.automatic
      ? () => useQuestionStore.getState().questions[0]?.pendingId === id
      : undefined);
    if (source || access) {
      if (answerRunning()) throw new LiveRequestError(i18n.t("backend:ai.generationRunning"));
      stream.setPending(mode, id, sources, options.about);
    }
    if (access) {
      const allowed = await access;
      request.validate(withImages);
      if (!stream.canDispatch(id)) throw new LiveRequestError(i18n.t("backend:ai.cancelled"));
      if (!allowed) throw new LiveRequestError(i18n.t("models:assist.permissions"));
    }
    if (source) {
      const images = await captureForRequest(request);
      if (!stream.canDispatch(id)) throw new LiveRequestError(i18n.t("backend:ai.cancelled"));
      options = { ...options, images };
    }
    await runUserAction(mode, question, { ...options, request, sources });
  } catch (error) {
    if (stream.turns === useStreamStore.getState().turns) stream.clearPending(id);
    throw error;
  }
}

/** Serialize admission, not generation. Each decision revalidates the
 * request captured at the click before it can have effects. */
export function inTurn<T>(task: () => T | Promise<T>): Promise<T> {
  const owner = useMeetingStore.getState().activeMeeting?.id;
  return useStreamStore.getState().turns.decide(owner, task);
}

const counts = { early: 0, kept: 0, withdrawn: 0, started: 0, held: 0, stoppedForYou: 0 };
type AutoAnswerEvent = keyof typeof counts;

/** One log line per event, with running totals; never any transcript text. */
export function logAutoAnswer(event: AutoAnswerEvent, detail?: string): void {
  counts[event] += 1;
  const totals = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ");
  logToFile("info", "auto-answer", `${event}${detail ? ` (${detail})` : ""}; totals: ${totals}`);
}
