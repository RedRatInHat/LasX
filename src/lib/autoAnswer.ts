// Auto-Answer on a provider's own turn detection (Cartesia, Deepgram Flux),
// and the rules for which automatic answer may be stopped:
// - an answer you asked for (a click or a shortcut) stops a running automatic one;
// - an automatic answer never stops yours;
// - an automatic answer to an incomplete question gives way to the
//   complete one.
// Stopped automatic answers aren't kept. Logs carry counts and timings only.

import { stopLiveRequest } from "./liveStream";
import { useMeetingStore } from "../stores/meetingStore";
import { logToFile } from "./logger";
import { runUserAction } from "./userAction";
import { requestToggles } from "../stores/assistSourcesStore";
import type { ImageAttachment, SelectionAbout, TurnSignal } from "./types";
import { useQuestionStore, type AutoAnswerRef } from "../stores/questionStore";
import { useStreamStore } from "../stores/streamStore";
import { isBackendCode } from "./backendMessage";

/** Longest wait for a stopped answer to let go before the next one starts. */
export const RELEASE_WAIT_MS = 2000;

/** Is this what the backend answers when another answer is already running? (It sends the code, not the words.) */
export function isRefused(err: unknown): boolean {
  return isBackendCode(err, "ai.generationRunning");
}

/** The same words, whatever the punctuation or case ("…first" and "…first?"). */
export function sameQuestion(a: string | null | undefined, b: string | null | undefined): boolean {
  const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return a != null && b != null && words(a) === words(b);
}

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
      if (!question) return { kind: "none" };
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

/**
 * Stops `ref` if it's still running, without keeping it. Resolves once it has
 * let go, at most RELEASE_WAIT_MS later, so the next answer isn't refused.
 */
export async function stopAutoAnswer(ref: AutoAnswerRef): Promise<void> {
  const stream = useStreamStore.getState();
  if (!stream.isRunning(ref.requestId)) return;
  stream.discardRequest(ref.requestId);
  await stopLiveRequest(ref.requestId);
  await Promise.race([ref.done, new Promise((resolve) => setTimeout(resolve, RELEASE_WAIT_MS))]);
}

/** Whether the newest automatic answer is still being sent or streamed. */
export function autoAnswerRunning(): boolean {
  const ref = useQuestionStore.getState().autoAnswer;
  return !!ref && useStreamStore.getState().isRunning(ref.requestId);
}

/** The stop has to run now. Reserve its acknowledgement in the same queue
 * as ordinary actions so a fast next press starts with the latest transcript. */
const stopping = new WeakMap<Set<string>, string>();
export function stopActiveAction(mode: string): Promise<boolean> | null {
  const state = useStreamStore.getState();
  const id = state.pendingRequestId ?? state.streamRequestId;
  if (!id || state.currentMode !== mode || !state.isRunning(id) || stopping.get(state.settled) === id) return null;
  stopping.set(state.settled, id);
  const stopped = stopLiveRequest(id).finally(() => {
    if (stopping.get(state.settled) === id) stopping.delete(state.settled);
  });
  void inTurn(() => stopped).catch(() => {});
  return stopped;
}

/** The same, for a component: an automatic answer doesn't lock your actions. */
export function useAutoAnswerRunning(): boolean {
  const requestId = useQuestionStore((s) => s.autoAnswer?.requestId);
  return useStreamStore((s) => requestId !== undefined && s.isRunning(requestId));
}

/** Before an answer you asked for: stop a running automatic one. */
export async function makeWayForYou(): Promise<void> {
  const store = useQuestionStore.getState();
  const ref = store.autoAnswer;
  if (!ref || !useStreamStore.getState().isRunning(ref.requestId)) return;
  store.setAutoAnswer(null);
  // Its answer is dropped, so the question goes back to a card to click.
  store.holdBack(ref.segmentId, ref.question);
  logAutoAnswer("stoppedForYou");
  await stopAutoAnswer(ref);
}

/**
 * An answer you asked for (a click or a shortcut). A running automatic answer
 * stops for it; an answer you asked for earlier doesn't, so this one is refused.
 * Settles with your answer, without holding up the Auto-Answer steps meanwhile.
 */
export function runYourAction(mode: string, question?: string, images?: ImageAttachment[], about?: SelectionAbout): Promise<void> {
  let answer: Promise<void> = Promise.resolve();
  // The pills as they are when you ask: a flip while this answer streams is for the next one.
  const sources = requestToggles();
  const owner = useMeetingStore.getState().activeMeeting?.id;
  const ledger = useStreamStore.getState().settled;
  return inTurn(async () => {
    if (autoAnswerRunning()) await makeWayForYou();
    if (owner !== useMeetingStore.getState().activeMeeting?.id || ledger !== useStreamStore.getState().settled) return;
    const opts = {
      ...(images && images.length > 0 ? { images } : {}),
      ...(sources ? { sources } : {}),
      ...(about ? { about } : {}),
    };
    answer = Object.keys(opts).length > 0 ? runUserAction(mode, question, opts) : runUserAction(mode, question);
  }).then(() => answer);
}

// A synchronous observer can reenter. Install the next gate before calling
// the task, and let a new meeting proceed without awaiting the old one.
const queues = new WeakMap<Set<string>, Promise<void>>();
export async function inTurn<T>(task: () => T | Promise<T>): Promise<T | undefined> {
  const ledger = useStreamStore.getState().settled;
  const owner = useMeetingStore.getState().activeMeeting?.id;
  const previous = queues.get(ledger);
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  queues.set(ledger, done);
  try {
    if (previous) await previous;
    if (ledger !== useStreamStore.getState().settled || owner !== useMeetingStore.getState().activeMeeting?.id) return;
    return await task();
  } finally {
    if (queues.get(ledger) === done) queues.delete(ledger);
    release();
  }
}

const counts = { early: 0, kept: 0, withdrawn: 0, answered: 0, held: 0, stoppedForYou: 0 };
type AutoAnswerEvent = keyof typeof counts;

/** One log line per event, with running totals; never any transcript text. */
export function logAutoAnswer(event: AutoAnswerEvent, detail?: string): void {
  counts[event] += 1;
  const totals = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ");
  logToFile("info", "auto-answer", `${event}${detail ? ` (${detail})` : ""}; totals: ${totals}`);
}
