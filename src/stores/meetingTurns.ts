import { NO_USER_REQUESTS, type LastUserRequests } from "../lib/contextScope";
import type { AIResponse, LiveDialogue, LiveTurnOrigin, SourceActivity } from "../lib/types";

/** The panel retains rich responses for its tabs and pins. Dialogue text and
 * causal edges have the lifetime of the meeting, including after eviction. */
export const RESPONSE_HISTORY_CAP = 100;
const CONTEXT_DEPTH = 4;
const EARLY_ACTIVITY_KEPT = 16;

interface Turn {
  at: number;
  mode: string;
  meetingId?: string;
  exchange: LiveDialogue["turns"][number];
  panel?: AIResponse;
  previous?: string;
  depends?: boolean;
  preview?: string;
}

/** One instance per meeting. Only the stream store writes it and publishes
 * immutable views to React. Neither tab order nor a pin owns another turn. */
export class MeetingTurns {
  private readonly turns = new Map<string, Turn>();
  private readonly withdrawn = new Set<string>();
  private readonly recent: string[] = [];
  private readonly pinned = new Set<string>();
  private readonly earlyActivity = new Map<string, SourceActivity[]>();

  private decision?: { owner?: string; done: Promise<void> };

  /** Reserve before running synchronous observers. Resetting this ledger also
   * releases the next overlay from work still settling on the old one. */
  async decide<T>(owner: string | undefined, task: () => T | Promise<T>): Promise<T> {
    const previous = this.decision;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    this.decision = { owner, done };
    try {
      if (previous && previous.owner === owner) await previous.done;
      return await task();
    } finally {
      if (this.decision?.done === done) this.decision = undefined;
      release();
    }
  }

  /** Activity can precede stream start, even in the other window. */
  holdActivity(id: string, item: SourceActivity) {
    if (this.closed(id)) return;
    const held = this.takeActivity(id);
    held.push(item);
    this.earlyActivity.set(id, held);
    if (this.earlyActivity.size > EARLY_ACTIVITY_KEPT) {
      const oldest = this.earlyActivity.keys().next().value;
      if (oldest !== undefined) this.earlyActivity.delete(oldest);
    }
  }

  takeActivity(id: string) {
    const held = this.earlyActivity.get(id);
    this.earlyActivity.delete(id);
    return held ?? [];
  }

  /** Stop-before-start is terminal across subscriber remounts. A redundant
   * terminal event cannot retroactively withdraw a successful completion. */
  reject(id: string) {
    this.earlyActivity.delete(id);
    if (!this.turns.has(id)) this.withdrawn.add(id);
  }

  closed(id: string) {
    return this.turns.has(id) || this.withdrawn.has(id);
  }

  discarded(id: string) {
    return this.withdrawn.has(id);
  }

  missingSubject(origin?: LiveTurnOrigin | null) {
    return !!(origin?.dependsOnParent && origin.parentId && this.withdrawn.has(origin.parentId));
  }

  /** Only a derivation inherits the provisional status of the original. */
  bind(origin?: LiveTurnOrigin) {
    if (!origin?.dependsOnParent || !origin.parentId) return origin;
    const previewId = this.turns.get(origin.parentId)?.preview;
    return previewId ? { ...origin, previewId } : origin;
  }

  complete(answer: AIResponse) {
    const id = answer.requestId ?? answer.id;
    const { origin, requestId, content } = answer;
    if (this.closed(id) || this.missingSubject(origin)) return false;
    this.turns.set(id, {
      at: answer.requestedAt ?? answer.timestamp, mode: answer.mode,
      meetingId: origin?.meetingId,
      exchange: {
        requestId, answer: content, question: origin?.question, hadImages: !!origin?.snapshot,
        ...(origin?.withSources ? { withSources: true } : {}),
      },
      panel: answer,
      previous: origin?.parentId, depends: origin?.dependsOnParent, preview: origin?.previewId,
    });
    this.recent.unshift(id);
    if (this.recent.length > RESPONSE_HISTORY_CAP) {
      const evicted = this.recent.pop()!;
      if (!this.pinned.has(evicted)) this.releasePanel(evicted);
    }
    return true;
  }

  confirm(preview: string) {
    for (const turn of this.turns.values()) {
      if (turn.preview !== preview) continue;
      turn.preview = undefined;
      const answer = turn.panel;
      if (answer?.origin) {
        turn.panel = { ...answer, origin: { ...answer.origin, previewId: undefined } };
      }
    }
  }

  /** Commit order is a topological order. A quoted exchange is a soft link,
   * so unrelated questions and their pins survive a retracted ancestor. */
  withdraw(id: string) {
    this.earlyActivity.delete(id);
    this.withdrawn.add(id);
    for (const [key, turn] of this.turns) {
      if (key !== id && turn.preview !== id &&
          !(turn.depends && turn.previous && this.withdrawn.has(turn.previous))) continue;
      this.withdrawn.add(key);
      this.turns.delete(key);
      this.pinned.delete(key);
    }
    for (let i = this.recent.length - 1; i >= 0; --i) {
      if (this.withdrawn.has(this.recent[i])) this.recent.splice(i, 1);
    }
  }

  /** Freeze eligible completions at the click. A revocation while queued
   * still removes its timestamp, including an evicted one. */
  clock() {
    const stamps = Array.from(this.turns, ([id, { at, mode, preview }]) => ({ id, at, mode, preview }))
      .filter(t => !t.preview);
    return (): LastUserRequests => {
      if (stamps.length === 0) return NO_USER_REQUESTS;
      const last: LastUserRequests = { anyAt: null, byMode: {} };
      for (const { id, at, mode } of stamps) {
        if (this.withdrawn.has(id)) continue;
        last.anyAt = at;
        last.byMode[mode] = at;
      }
      return last;
    };
  }

  /** A selection and an automatic answer follow the same edges. The panel
   * controls which images are available, never which valid text survives. */
  branch(meetingId: string, id: string | undefined, onlyHead: boolean, automatic: boolean) {
    const rows: LiveDialogue["turns"] = [];
    while (id && rows.length < CONTEXT_DEPTH) {
      const turn = this.turns.get(id);
      if (!turn || turn.meetingId !== meetingId || (automatic && turn.preview) || !turn.exchange.answer.trim()) break;
      rows.push({ ...turn.exchange });
      if (onlyHead) break;
      id = turn.previous;
    }
    return rows;
  }

  confirmedHead() {
    let latest: string | undefined;
    for (const [id, turn] of this.turns) if (!turn.preview) latest = id;
    return latest;
  }

  private releasePanel(id: string) {
    const turn = this.turns.get(id);
    if (turn) turn.panel = undefined;
  }

  pin(answer: AIResponse, pinned: boolean) {
    const key = answer.requestId ?? answer.id;
    if (pinned) this.pinned.add(key);
    else {
      this.pinned.delete(key);
      if (!this.recent.includes(key)) this.releasePanel(key);
    }
  }

  private answers(keys: Iterable<string>) {
    const rows: AIResponse[] = [];
    for (const key of keys) {
      const row = this.turns.get(key)?.panel;
      if (row) rows.push(row);
    }
    return rows;
  }

  view() {
    return {
      responseHistory: this.answers(this.recent),
      pinnedResponses: this.answers(this.pinned).map((r) => ({ ...r, pinned: true })),
    };
  }
}
