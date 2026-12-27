import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveScope } from "../lib/contextScope";
import { selectLiveHistory } from "../lib/liveRequest";
import { settleLiveRequest } from "../lib/liveStream";
import type { IntelligenceMode, LiveTurnOrigin, Meeting } from "../lib/types";
import { useMeetingStore } from "./meetingStore";
import { requestClock, RESPONSE_HISTORY_CAP, useStreamStore } from "./streamStore";

const store = useStreamStore.getState;
const base = 1_700_000_000_000;
const owner = "live";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(base);
  useMeetingStore.getState().setActiveMeeting({ id: owner } as Meeting);
  store().resetForMeeting();
});

afterEach(() => {
  store().resetForMeeting();
  useMeetingStore.getState().setActiveMeeting(null);
  vi.useRealTimers();
});

function start(id: string, mode: IntelligenceMode, origin: Partial<LiveTurnOrigin> = {}) {
  store().setPending(mode, id, undefined, undefined, { meetingId: owner, ...origin });
  store().startStream(mode, "test", "codex_cli", { requestId: id });
  store().appendToken(id);
}

function complete(id: string, mode: IntelligenceMode, origin?: Partial<LiveTurnOrigin>) {
  start(id, mode, origin);
  store().endStream(10);
}

it("an evicted boundary survives with or without a pin and rolls back only on withdrawal", () => {
  complete("old", "Recap");
  vi.setSystemTime(base + 1000);
  complete("recent", "Recap");
  store().pinResponse(store().currentId!);
  for (let i = 0; i <= RESPONSE_HISTORY_CAP; i++) complete("next-" + i, "Assist");
  const atClick = requestClock(store());
  const since = () => resolveScope({ kind: "since_last_same", minutes: 0 }, "Recap", "Recap", atClick(), Date.now());
  expect(store().responseHistory).toHaveLength(100);
  expect(store().pinnedResponses.map(r => r.content)).toEqual(["recent"]);
  expect(since()?.since_ms).toBe(base + 1000);
  store().unpinResponse(store().pinnedResponses[0].id);
  expect(since()?.since_ms).toBe(base + 1000);
  vi.setSystemTime(base + 2000);
  complete("latest", "Recap");
  store().discardRequest("recent");
  expect(since()?.since_ms).toBe(base);
  expect(requestClock(store())().byMode.Recap).toBe(base + 2000);
});

it("old pinned branches retain their ancestry while a panel full of drafts cannot replace a confirmed turn", () => {
  complete("source", "AskQuestion");
  complete("short", "Shorten", { parentId: "source", dependsOnParent: true });
  const pinnedId = store().currentId!;
  store().pinResponse(pinnedId);
  complete("new", "Assist");
  for (let i = 0; i <= RESPONSE_HISTORY_CAP; ++i) {
    const id = "draft-" + i;
    complete(id, "Assist", { previewId: id });
  }
  store().setResponseTab(`pinned-${pinnedId}`);
  expect(selectLiveHistory("AskQuestion").turns.map(t => t.answer)).toEqual(["short", "source"]);
  expect(selectLiveHistory("Assist", true).turns.map(t => t.answer)).toEqual(["new"]);
  store().discardRequest("source");
  expect(store().pinnedResponses).toEqual([]);
  expect(store().isDiscarded("short")).toBe(true);
  expect(store().isDiscarded("new")).toBe(false);
});

it("a terminal event before start is final even when the subscriber is recreated", () => {
  settleLiveRequest("early", { kind: "cancelled", latencyMs: 0 });
  store().addActivity("early", { kind: "notice", label: "old", chip: null });
  store().startStream("Assist", "test", "test", { requestId: "early" });
  expect(store().isStreaming).toBe(false);
  complete("new", "Assist");
  settleLiveRequest("new", { kind: "failed", message: "late error" });
  expect(store().isDiscarded("new")).toBe(false);
  expect(store().currentContent).toBe("new");
  store().resetForMeeting();
  start("early", "Assist");
  expect(store().currentNotices).toEqual([]);
});

// Replayable generated commands. The oracle is an unbounded chronological
// list with transitive dependency sets. It never calls the production graph
// traversal, request clock or retention policy to decide what should survive.
function random(seed: number) {
  let word = seed;
  return (n: number) => {
    word ^= word << 13;
    word ^= word >>> 17;
    word ^= word << 5;
    return (word >>> 0) % n;
  };
}

interface Fact {
  id: string;
  mode: IntelligenceMode;
  at: number;
  requires: Set<string>;
  draft?: string;
  previous?: Fact;
  image?: string;
}

const modes: IntelligenceMode[] = ["Recap", "Assist", "Shorten", "AskQuestion", "WhatToSay", "FollowUp"];

describe("meeting invariants under arbitrary event sequences", () => {
  const traces = Array.from({ length: 64 }, (_, i) => ({
    seed: (i + 1) * 104729,
    long: (i >= 32 && i < 40) || i >= 56,
  }));
  it.each(traces)("seed $seed, long meeting $long", ({ seed, long }) => {
    const draw = random(seed);
    let meetingId = owner;
    let facts: Fact[] = [];
    // The oracle retains all successful events. Only the list of clickable
    // tabs is trimmed. A removal cannot bring back an already evicted tab.
    let visible: Fact[] = [];
    let evictions = 0;
    const pins = new Set<string>();
    const issued: string[] = [];
    let frozen: { read: ReturnType<typeof requestClock>; eligible: Fact[] } | undefined;

    function clock(rows: Fact[]) {
      const byMode: Record<string, number> = {};
      for (const row of rows) byMode[row.mode] = row.at;
      return { anyAt: rows[rows.length - 1]?.at ?? null, byMode };
    }

    function expectedContext(head: Fact | undefined, eligible: Fact[]) {
      const answers: string[] = [];
      for (let f = head; f && eligible.includes(f) && answers.length < 4; f = f.previous) {
        answers.push(f.id);
      }
      return answers;
    }

    for (let i = 0; i < (long ? 720 : 240); ++i) {
      const context = "seed " + seed + " step " + i;
      const at = base + i * 10;
      vi.setSystemTime(at);
      const action = draw(100);
      // Revocation and confirmation can refer to lines that were evicted.
      const candidates = action >= 54 && action < 73 ? facts : visible;
      const subject = candidates[draw(candidates.length || 1)];
      if (!long && action < 3) {
        // Exercise reusing IDs only after the boundary. No marker, clock,
        // attachment, buffered activity or pin may be inherited.
        const retired = store().turns;
        store().resetForMeeting();
        meetingId = "meeting-" + i;
        useMeetingStore.getState().setActiveMeeting({ id: meetingId } as Meeting);
        expect(store().turns, context).not.toBe(retired);
        facts = [];
        visible = [];
        pins.clear();
        issued.length = 0;
        frozen = undefined;
      } else if (!subject || action < 54) {
        const id = "task-" + issued.length;
        issued.push(id);
        const mode = modes[draw(modes.length)];
        const previous = draw(4) ? subject : undefined;
        const depends = !!previous && draw(2) === 1;
        const draft = depends ? previous?.draft : (draw(4) === 0 ? id : undefined);
        const image = depends ? previous?.image : (draw(3) === 0 ? "image-" + id : undefined);
        const origin: Partial<LiveTurnOrigin> = {
          meetingId,
          parentId: previous?.id, dependsOnParent: depends,
          previewId: !depends ? draft : undefined,
          snapshot: image ? { provider: "codex_cli", images: [{ media_type: "image/png", data: image }] } : undefined,
        };
        start(id, mode, origin);
        // A duplicated start or another late start cannot clear the tokens.
        store().startStream(mode, "other", "other", { requestId: draw(2) ? id : "foreign" });
        expect(store().currentContent, context).toBe(id);
        const stopping = draw(6) === 0;
        if (stopping) useStreamStore.setState({ stopping: true });
        if (stopping && draw(2)) {
          settleLiveRequest(id, { kind: "cancelled", latencyMs: 20 });
          settleLiveRequest(id, { kind: "complete", latencyMs: 20 });
        } else if (draw(10) === 0) {
          settleLiveRequest(id, { kind: "failed", message: "failed" });
        } else {
          settleLiveRequest(id, { kind: "complete", latencyMs: 10 });
          if (stopping) settleLiveRequest(id, { kind: "cancelled", latencyMs: 20 });
          const requires = new Set(depends && previous ? [...previous.requires, previous.id] : []);
          const committed = { id, mode, at, requires, previous, draft, image };
          facts.push(committed);
          visible.push(committed);
          if (visible.length > RESPONSE_HISTORY_CAP) {
            visible.shift();
            evictions++;
          }
        }
      } else if (action < 65) {
        store().discardRequest(subject.id);
        facts = facts.filter(row => {
          const removed = row.id === subject.id || row.requires.has(subject.id);
          if (removed) pins.delete(row.id);
          return !removed;
        });
        visible = visible.filter(row => facts.includes(row));
      } else if (action < 73) {
        if (subject.draft) {
          const id = subject.draft;
          store().confirmPreview(id);
          for (const row of facts) if (row.draft === id) row.draft = undefined;
        }
      } else if (action < 83) {
        const row = store().responseHistory.find(r => r.requestId === subject.id)!;
        if (pins.delete(subject.id)) store().unpinResponse(row.id);
        else { pins.add(subject.id); store().pinResponse(row.id); }
      } else if (action < 89) {
        const id = issued[draw(issued.length)];
        store().startStream("Assist", "late", "late", { requestId: id });
        settleLiveRequest(id, { kind: "complete", latencyMs: 0 });
        expect(store().isStreaming, context).toBe(false);
      } else if (action < 94) {
        frozen = { read: requestClock(store()), eligible: facts.filter(row => !row.draft) };
      } else {
        const row = store().responseHistory.find(r => r.requestId === subject.id)!;
        store().setResponseTab(`resp-${row.id}`);
        const history = selectLiveHistory("AskQuestion");
        expect(history.turns.map(t => t.answer), context).toEqual(expectedContext(subject, facts));
        expect(history.snapshot?.images[0].data, context).toBe(subject.image);
      }

      const confirmed = facts.filter(f => !f.draft);
      const automatic = selectLiveHistory("Assist", true);
      expect(automatic.snapshot, context).toBeUndefined();
      // All four hops must match, including when the visible panel was
      // evicted and a withdrawal exposed a much older independent branch.
      expect(automatic.meetingId, context).toBe(meetingId);
      expect(automatic.turns.map(t => t.answer), context).toEqual(
        expectedContext(confirmed[confirmed.length - 1], confirmed),
      );
      expect(store().turns.branch("other", confirmed[confirmed.length - 1]?.id, false, true), context).toEqual([]);
      expect(store().responseHistory.map(r => r.content), context).toEqual(visible.map(f => f.id).reverse());
      expect(store().pinnedResponses.map(r => r.content), context).toEqual([...pins]);
      expect(requestClock(store())(), context).toEqual(clock(confirmed));
      if (frozen) expect(frozen.read(), context).toEqual(clock(frozen.eligible.filter(f => facts.includes(f))));
    }
    if (long) expect(evictions).toBeGreaterThan(0);
  });
});

it.each([[94, false], [100, false], [101, false], [102, false], [103, false], [104, false], [103, true]] as const)(
  "restores independent context after withdrawing %i descendants (pinned %s)", (count, pin) => {
    complete("independent", "AskQuestion");
    if (pin) store().pinResponse(store().currentId!);
    vi.advanceTimersByTime(100);
    complete("root", "Assist", { parentId: "independent", dependsOnParent: false });
    let latest = "root";
    for (let i = 0; i < count; i++) {
      complete("child-" + i, "Shorten", { parentId: latest, dependsOnParent: true });
      latest = "child-" + i;
    }
    const clock = requestClock(store());
    store().discardRequest("root");
    expect(clock().anyAt).toBe(base);
    expect(selectLiveHistory("Assist", true).turns.map(t => t.answer)).toEqual(["independent"]);
    expect(store().pinnedResponses).toHaveLength(pin ? 1 : 0);
  },
);
