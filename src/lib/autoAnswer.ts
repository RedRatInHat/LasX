// Auto-Answer on a provider's own turn detection (Cartesia, Deepgram Flux),
// and the rules for which automatic answer may be stopped:
// - an answer you asked for (a click or a shortcut) stops a running automatic one;
// - an automatic answer never stops yours;
// - an automatic answer to an incomplete question gives way to the
//   complete one.
// Stopped automatic answers aren't kept. Logs carry counts and timings only.

import { cancelGeneration } from "./ipc";
import { logToFile } from "./logger";
import { runUserAction } from "./userAction";
import { prepareAssistCapture } from "./assistCapture";
import { requestToggles } from "../stores/assistSourcesStore";
import type { ImageAttachment, SelectionAbout, TurnSignal } from "./types";
import { useQuestionStore, type AutoAnswerRef } from "../stores/questionStore";
import { displayedAnswer, useStreamStore } from "../stores/streamStore";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { answerImages, canAttachImages, imageRefusal } from "./imageAttachments";
import { isBackendCode } from "./backendMessage";
import { liveImageTier, requestForAction } from "./liveAgent";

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
  await cancelGeneration(ref.requestId).catch(() => {});
  // Stopped while still sending: no end event will settle the progress.
  useStreamStore.getState().clearPending(ref.requestId);
  await Promise.race([ref.done, new Promise((resolve) => setTimeout(resolve, RELEASE_WAIT_MS))]);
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
  store.setAutoAnswer(null);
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
export function runYourAction(mode: string, question?: string, images?: ImageAttachment[], about?: SelectionAbout): Promise<void> {
  let answer: Promise<void> = Promise.resolve();
  // Snapshot before waiting. A later mode switch must never upgrade an earlier request.
  const agent = requestForAction(mode);
  // Voice Ask has no composer. A composer sends exactly the visible chips
  // (including [] after removal). Pin the same answer before the async queue.
  const open = mode === "AskQuestion" && !about ? displayedAnswer(useStreamStore.getState()) : null;
  const config = useConfigStore.getState();
  const previous = answerImages(open, useMeetingStore.getState().activeMeeting?.id, config.llmProvider);
  if (images === undefined && previous && canAttachImages(config, liveImageTier())) images = previous;
  const imageAnswer = open && previous && images?.length && images.every((image) => previous.includes(image))
    ? open : undefined;
  // The pills as they are when you ask: a flip while this answer streams is for the next one.
  const sources = requestToggles();
  // Only a deliberate Assist. Auto-Answer never passes here, and Ask owns its attachments.
  const capture = mode === "Assist" ? prepareAssistCapture() : null;
  return inTurn(async () => {
    if (autoAnswerRunning()) await makeWayForYou(agent && mode === "Assist" ? question : undefined);
    if (imageAnswer) {
      const refusal = imageRefusal(useConfigStore.getState(), liveImageTier());
      if (refusal) throw new Error(refusal);
    }
    if (capture) {
      const frames = await capture(answerRunning());
      if (!frames) return;
      images = frames;
    }
    const opts = {
      ...(agent ? { agent } : {}),
      ...(images && images.length > 0 ? { images } : {}),
      ...(imageAnswer ? { imageAnswer } : {}),
      ...(sources ? { sources } : {}),
      ...(about ? { about } : {}),
    };
    if (agent && agent !== requestForAction(mode)) return;
    answer = Object.keys(opts).length > 0 ? runUserAction(mode, question, opts) : runUserAction(mode, question);
  }).then(() => answer);
}

// Decisions run one at a time, so one never starts while another's stop is
// still letting go. With nothing queued, a step runs at once.
let queued: Promise<unknown> | null = null;

/** Runs `task` once the previous Auto-Answer step has finished (now, if none is running). */
export function inTurn<T>(task: () => T | Promise<T>): Promise<T> {
  let result: Promise<T>;
  if (queued) {
    result = queued.then(task, task);
  } else {
    try {
      result = Promise.resolve(task());
    } catch (err) {
      result = Promise.reject(err);
    }
  }
  const settled = result.then(() => {}, () => {});
  queued = settled;
  void settled.then(() => {
    if (queued === settled) queued = null;
  });
  return result;
}

const counts = { early: 0, kept: 0, withdrawn: 0, answered: 0, held: 0, stoppedForYou: 0 };
type AutoAnswerEvent = keyof typeof counts;

/** One log line per event, with running totals; never any transcript text. */
export function logAutoAnswer(event: AutoAnswerEvent, detail?: string): void {
  counts[event] += 1;
  const totals = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ");
  logToFile("info", "auto-answer", `${event}${detail ? ` (${detail})` : ""}; totals: ${totals}`);
}
