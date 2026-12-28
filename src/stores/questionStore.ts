import { create } from "zustand";
import type { DetectedQuestion } from "../lib/types";

/** Ignore prose punctuation and casing. Preserve identifiers and operators:
 * the final transcript may correct a language name or comparison symbol. */
export function questionRevision(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{S}\p{Pc}#]+/gu, " ").trim();
}

export function sameQuestion(a: string | null | undefined, b: string | null | undefined): boolean {
  return a != null && b != null && questionRevision(a) === questionRevision(b);
}

interface Candidate extends DetectedQuestion {
  grant?: ReturnType<typeof import("../lib/liveRequest").liveGrant>;
}

export interface TrackedQuestion extends Candidate {
  assisted: boolean;
  /** Only this generation may complete this revision of the card. */
  pendingId?: string;
  /** Transcript line the question came from (lines grow while someone talks). */
  segmentId?: string;
  /** Unanswered when the panel came back, so it may be old: Auto-Answer skips it. */
  heldBack?: boolean;
}

/** An automatic answer NexQ started, so it knows what it may stop. */
export interface AutoAnswerRef {
  requestId: string;
  /** Live tasks may already have side effects. Do not silently stop and replay them. */
  agent?: boolean;
  /** Until the actual IPC boundary, a newer question can replace this work. */
  preparing?: () => boolean;
  /** Transcript line the question came from. */
  segmentId?: string;
  question: string;
  /** Started on "probably done" and not yet confirmed by the turn's end. */
  early: boolean;
  /** Settles once the answer has finished, was stopped, or was refused. */
  done: Promise<void>;
}

/** `tracked`, told who asked when a later sighting of the question knows it (a speaker settled after the first one). */
function withKey(tracked: TrackedQuestion, seen: DetectedQuestion): TrackedQuestion {
  return seen.speakerKey && seen.speakerKey !== tracked.speakerKey ? { ...tracked, speakerKey: seen.speakerKey } : tracked;
}

const sameAsker = (a?: string | null, b?: string | null): boolean => !a || !b || a === b;

/** A provider may revise any line, even after another answer has finished.
 * Receipts outlive the card, including a failed or explicitly stopped turn. */
interface Line {
  checked?: string;
  detections?: Map<string, string>;
  turn?: symbol;
  handled?: Set<string>;
  answer?: AutoAnswerRef;
}

interface QuestionState {
  questions: TrackedQuestion[];
  /** Whether the question panel has looked at this meeting's transcript yet. */
  panelSeen: boolean;

  addQuestion: (question: Candidate, segmentId?: string) => void;
  /** Records a final line's text. False when it was already checked as it is. */
  checkLine: (id: string, text: string) => boolean;
  setPanelSeen: () => void;
  holdBackUnanswered: () => void;
  dismiss: (index: number) => void;
  clear: () => void;

  /** The active automatic request is used for manual preemption only. */
  autoAnswer: AutoAnswerRef | null;
  setAutoAnswer: (ref: AutoAnswerRef) => void;
  answerFor: (segmentId: string) => AutoAnswerRef | undefined;
  releaseAnswer: (ref: AutoAnswerRef) => void;
  confirmAnswer: (ref: AutoAnswerRef) => void;
  hasFinal: (segmentId: string, revision: string) => boolean;
  beginAnswer: (question: DetectedQuestion, segmentId: string | undefined, requestId: string) => void;
  settleRequest: (requestId: string, answered: boolean) => void;
  /** The question stays a card to click; Auto-Answer leaves it alone. */
  holdBack: (segmentId: string | undefined, text: string) => void;
  /** Only Web Speech delivers its scored sentence separately. */
  noteDetection: (id: string, text: string, line: string) => void;
  detectionFor: (id: string, line: string) => string | undefined;
  /** Apply the newest classification, returning exactly the superseded automatic owner. */
  reconcileFinal: (id: string, question: Candidate | null) => AutoAnswerRef | undefined;
  markTurnLine: (segmentId: string) => () => boolean;
  claimFinal: (segmentId: string, revision: string) => boolean;
  isTurnLine: (segmentId: string | undefined) => boolean;
}

// The panel unmounts on a layout switch and while Settings is open, so what it
// has found and answered lives here, for the meeting.
export const useQuestionStore = create<QuestionState>((set, get) => {
  const lines = new Map<string, Line>();
  function line(id: string) {
    const value = lines.get(id) ?? {};
    lines.set(id, value);
    return value;
  }
  function change(ref: AutoAnswerRef, next?: AutoAnswerRef) {
    if (ref.segmentId) {
      const entry = line(ref.segmentId);
      if (entry.answer?.requestId === ref.requestId) entry.answer = next;
    }
    set((state) => state.autoAnswer?.requestId === ref.requestId ? { autoAnswer: next ?? null } : state);
  }
  return {
    questions: [],
    panelSeen: false,
    autoAnswer: null,

    addQuestion: (q, segmentId) =>
      set((state) => {
        const prev = state.questions;
        // Eligibility belongs to this revision, not to the paragraph ID.
        if (segmentId) {
          const i = prev.findIndex((p) => p.segmentId === segmentId);
          if (i >= 0) {
            const known = withKey(prev[i], q);
            if (sameQuestion(prev[i].text, q.text)) {
              return known === prev[i] ? state : { questions: prev.map((p, j) => (j === i ? known : p)) };
            }
            const revised = { ...q, speakerKey: known.speakerKey, segmentId, assisted: false };
            return { questions: prev.map((p, j) => j === i ? revised : p) };
          }
        }
        // The same words again from the same person (or from someone not told apart) are the
        // same question; from another known speaker they are a new question with its own card.
        if (prev.length > 0 && prev[0].text === q.text && sameAsker(prev[0].speakerKey, q.speakerKey)) {
          const known = withKey(prev[0], q);
          return known === prev[0] ? state : { questions: [known, ...prev.slice(1)] };
        }
        return { questions: [{ ...q, assisted: false, segmentId }, ...prev].slice(0, 10) };
      }),

    checkLine: (id, text) => {
      const entry = line(id);
      if (entry.checked === text) return false;
      entry.checked = text;
      return true;
    },

    setPanelSeen: () => set({ panelSeen: true }),

    holdBackUnanswered: () =>
      set((state) => ({
        questions: state.questions.map((q) => (q.assisted ? q : { ...q, heldBack: true })),
      })),

    dismiss: (index) =>
      set((state) => ({ questions: state.questions.filter((_, i) => i !== index) })),

    clear: () => {
      lines.clear();
      set({ questions: [], panelSeen: false, autoAnswer: null });
    },

    setAutoAnswer: (ref) => {
      if (ref.segmentId) line(ref.segmentId).answer = ref;
      set({ autoAnswer: ref });
    },
    answerFor: (id) => lines.get(id)?.answer,
    releaseAnswer: (ref) => change(ref),
    confirmAnswer: (ref) => change(ref, { ...ref, early: false }),

    beginAnswer: (q, segmentId, requestId) =>
      set((state) => {
        const i = state.questions.findIndex((p) => segmentId === undefined ? p === q : p.segmentId === segmentId);
        const pending = { assisted: false, pendingId: requestId, heldBack: false };
        if (i < 0) {
          return { questions: [{ ...q, ...pending, segmentId }, ...state.questions].slice(0, 10) };
        }
        return {
          questions: state.questions.map((p, j) =>
            j === i ? { ...withKey(p, q), text: q.text, ...pending } : p),
        };
      }),
    settleRequest: (requestId, answered) =>
      set((state) => {
        const release = state.autoAnswer?.requestId === requestId;
        if (!answered && release && state.autoAnswer?.segmentId) {
          const entry = line(state.autoAnswer.segmentId);
          if (entry.answer?.requestId === requestId) entry.answer = undefined;
        }
        if (!release && !state.questions.some((q) => q.pendingId === requestId)) return state;
        return {
          autoAnswer: release ? null : state.autoAnswer,
          questions: state.questions.map((q) => q.pendingId === requestId
            ? { ...q, pendingId: undefined, assisted: answered, heldBack: !answered }
            : q),
        };
      }),
    holdBack: (segmentId, text) =>
      set((state) => ({
        questions: state.questions.map((q) =>
          (segmentId !== undefined ? q.segmentId === segmentId : q.text === text)
            ? { ...q, pendingId: undefined, assisted: false, heldBack: true }
            : q),
      })),

    noteDetection: (id, text, source) => {
      if (!source.trimEnd().endsWith(text)) return;
      const entry = line(id);
      const hints = entry.detections ??= new Map();
      if (hints.get(source) === text) return;
      hints.set(source, text);
      if (entry.checked === source) entry.checked = undefined;
    },
    detectionFor: (id, text) => lines.get(id)?.detections?.get(text),

    reconcileFinal: (id, question) => {
      const state = get();
      const entry = line(id);
      if (question && entry.handled?.has(questionRevision(question.text))) return;
      // Every final projects the same card, even with Auto-Answer off. An
      // explicit turn signal owns its request until the queued turn decision
      // can confirm or withdraw it. Quiet lines reconcile their request here.
      const obsolete = !entry.turn && entry.answer && !sameQuestion(entry.answer.question, question?.text)
        ? entry.answer : undefined;
      if (obsolete) change(obsolete);
      if (question) {
        state.addQuestion(question, id);
      } else if (state.questions.some(q => q.segmentId === id)) {
        // Withdrawing the latest candidate must not arm a previous card.
        if (state.questions[0]?.segmentId === id) state.holdBackUnanswered();
        set(s => ({ questions: s.questions.filter(q => q.segmentId !== id) }));
      }
      return obsolete;
    },

    hasFinal: (id, revision) => !!lines.get(id)?.handled?.has(revision),
    claimFinal: (id, revision) => {
      const seen = line(id).handled ??= new Set<string>();
      if (seen.has(revision)) return false;
      seen.add(revision);
      return true;
    },
    markTurnLine: (id) => {
      const token = Symbol();
      line(id).turn = token;
      return () => lines.get(id)?.turn === token;
    },
    isTurnLine: (id) => id !== undefined && !!lines.get(id)?.turn,
  };
});
