import { create } from "zustand";
import type { DetectedQuestion } from "../lib/types";

export interface TrackedQuestion extends DetectedQuestion {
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

/** Text of each final line when it was last checked for a question. */
const checkedText = new Map<string, string>();

/**
 * Lines from a provider that detects turns (Cartesia, Deepgram Flux): Auto-Answer
 * follows the provider's signals there, not the quiet wait.
 */
const turnLines = new Set<string>();
// Keep receipts independently of the transient answer/card. A repeated
// provider event is not permission to retry a stopped or failed operation.
const handledFinals = new Map<string, Set<string>>();

interface QuestionState {
  questions: TrackedQuestion[];
  /** Whether the question panel has looked at this meeting's transcript yet. */
  panelSeen: boolean;

  addQuestion: (question: DetectedQuestion, segmentId?: string) => void;
  /** Records a final line's text. False when it was already checked as it is. */
  checkLine: (id: string, text: string) => boolean;
  setPanelSeen: () => void;
  holdBackUnanswered: () => void;
  dismiss: (index: number) => void;
  clear: () => void;

  /** The newest automatic answer NexQ started (it may have finished since). */
  autoAnswer: AutoAnswerRef | null;
  setAutoAnswer: (ref: AutoAnswerRef | null) => void;
  beginAnswer: (question: DetectedQuestion, segmentId: string | undefined, requestId: string) => void;
  settleRequest: (requestId: string, answered: boolean) => void;
  /** The question stays a card to click; Auto-Answer leaves it alone. */
  holdBack: (segmentId: string | undefined, text: string) => void;
  /** The line's question became `text`: a new question, not answered yet. */
  reviseLine: (segmentId: string, text: string) => void;
  markTurnLine: (segmentId: string) => void;
  claimFinal: (segmentId: string, revision: string) => boolean;
  isTurnLine: (segmentId: string | undefined) => boolean;
}

// The panel unmounts on a layout switch and while Settings is open, so what it
// has found and answered lives here, for the meeting.
export const useQuestionStore = create<QuestionState>((set) => ({
  questions: [],
  panelSeen: false,
  autoAnswer: null,

  addQuestion: (q, segmentId) =>
    set((state) => {
      const prev = state.questions;
      // The same line grew: update its question in place (unless already answered).
      if (segmentId) {
        const i = prev.findIndex((p) => p.segmentId === segmentId);
        if (i >= 0) {
          const known = withKey(prev[i], q);
          if (prev[i].assisted || prev[i].pendingId || prev[i].text === q.text) return known === prev[i] ? state : { questions: prev.map((p, j) => (j === i ? known : p)) };
          return { questions: prev.map((p, j) => (j === i ? { ...known, text: q.text, heldBack: false } : p)) };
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
    if (checkedText.get(id) === text) return false;
    checkedText.set(id, text);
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
    checkedText.clear();
    turnLines.clear();
    handledFinals.clear();
    set({ questions: [], panelSeen: false, autoAnswer: null });
  },

  setAutoAnswer: (ref) => set({ autoAnswer: ref }),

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
      const release = !answered && state.autoAnswer?.requestId === requestId;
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

  reviseLine: (segmentId, text) =>
    set((state) => ({
      questions: state.questions.map((q) =>
        q.segmentId === segmentId ? { ...q, text, pendingId: undefined, assisted: false, heldBack: false } : q),
    })),

  claimFinal: (segmentId, revision) => {
    const seen = handledFinals.get(segmentId) ?? new Set<string>();
    if (seen.has(revision)) return false;
    seen.add(revision);
    handledFinals.set(segmentId, seen);
    return true;
  },
  markTurnLine: (segmentId) => {
    turnLines.add(segmentId);
  },

  isTurnLine: (segmentId) => segmentId !== undefined && turnLines.has(segmentId),
}));
