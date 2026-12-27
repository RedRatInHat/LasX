import { NO_USER_REQUESTS, type LastUserRequests } from "../lib/contextScope";
import type { AIResponse, LiveTurnOrigin, SourceActivity } from "../lib/types";

/** Keep payloads for the panel, its pins and the ancestors the model can use.
 * Timestamps and dependency edges live until the meeting ends. */
export const RESPONSE_HISTORY_CAP = 100;
const CONTEXT_DEPTH = 4;
const EARLY_ACTIVITY_KEPT = 16;

interface Turn {
  at: number;
  mode: string;
  previous?: string;
  depends?: boolean;
  preview?: string;
}

/** One instance per meeting. Only the stream store writes it and publishes
 * immutable views to React. Neither tab order nor a pin owns another turn. */
export class MeetingTurns {
  private readonly turns = new Map<string, Turn>();
  private readonly withdrawn = new Set<string>();
  private readonly payload = new Map<string, AIResponse>();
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
    const { origin } = answer;
    if (this.closed(id) || this.missingSubject(origin)) return false;
    this.turns.set(id, {
      at: answer.requestedAt ?? answer.timestamp, mode: answer.mode,
      previous: origin?.parentId, depends: origin?.dependsOnParent, preview: origin?.previewId,
    });
    this.payload.set(id, answer);
    this.recent.unshift(id);
    if (this.recent.length > RESPONSE_HISTORY_CAP) {
      this.recent.pop();
      this.compact();
    }
    return true;
  }

  confirm(preview: string) {
    for (const [id, turn] of this.turns) {
      if (turn.preview !== preview) continue;
      turn.preview = undefined;
      const answer = this.payload.get(id);
      if (answer?.origin) {
        this.payload.set(id, { ...answer, origin: { ...answer.origin, previewId: undefined } });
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
      this.payload.delete(key);
      this.pinned.delete(key);
    }
    for (let i = this.recent.length - 1; i >= 0; --i) {
      if (this.withdrawn.has(this.recent[i])) this.recent.splice(i, 1);
    }
    this.compact();
  }

  /** Freeze eligible completions at the click. A revocation while queued
   * still removes its timestamp, including an evicted one. */
  clock() {
    const stamps = Array.from(this.turns).filter(([, t]) => !t.preview);
    return (): LastUserRequests => {
      if (stamps.length === 0) return NO_USER_REQUESTS;
      const last: LastUserRequests = { anyAt: null, byMode: {} };
      for (const [id, { at, mode }] of stamps) {
        if (this.withdrawn.has(id)) continue;
        last.anyAt = at;
        last.byMode[mode] = at;
      }
      return last;
    };
  }

  private *chain(id: string | undefined) {
    for (let depth = 0; id && depth < CONTEXT_DEPTH; ++depth) {
      const turn = this.turns.get(id);
      if (!turn) return;
      yield id;
      id = turn.previous;
    }
  }

  /** The exact same ancestry budget for a pin, a history tab and Current. */
  branch(head: AIResponse, onlyHead: boolean) {
    if (onlyHead) return [head];
    return this.answers(this.chain(head.requestId ?? head.id));
  }

  confirmedHead() {
    // More than a panel of speculative responses must not displace the
    // conversation or promote a pinned (potentially much older) answer.
    let latest: string | undefined;
    for (const [id, turn] of this.turns) if (!turn.preview) latest = id;
    return latest ? this.payload.get(latest) : undefined;
  }

  private compact() {
    const head = this.confirmedHead();
    const keep = new Set(this.chain(head?.requestId ?? head?.id));
    for (const key of [...this.recent, ...this.pinned]) {
      for (const id of this.chain(key)) keep.add(id);
    }
    for (const id of this.payload.keys()) if (!keep.has(id)) this.payload.delete(id);
  }

  pin(answer: AIResponse, pinned: boolean) {
    const key = answer.requestId ?? answer.id;
    if (pinned) this.pinned.add(key);
    else {
      this.pinned.delete(key);
      this.compact();
    }
  }

  private answers(keys: Iterable<string>) {
    const rows: AIResponse[] = [];
    for (const key of keys) {
      const row = this.payload.get(key);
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
