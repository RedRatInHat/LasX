import { create } from "zustand";
import type { AIResponse, IntelligenceMode, LiveTurnOrigin, SelectionAbout, SourceActivity, SourceChip, SourceToggles, StreamSource } from "../lib/types";
import { dedupeChips } from "../lib/sourceChips";
import { stripThinkTags } from "../lib/utils";
import { NO_USER_REQUESTS, type LastUserRequests } from "../lib/contextScope";

/** Every answer of the meeting is kept, up to this many (newest first). */
export const RESPONSE_HISTORY_CAP = 100;
type ResponseTab = "current" | `resp-${string}` | `pinned-${string}`;

/**
 * Where the current request is:
 * - `sending`: the user acted, no `llm_stream_start` yet
 * - `waiting`: started, no tokens yet
 * - `thinking`: the model is reasoning (backend thinking event, or <think> tokens)
 * - `writing`: visible words are arriving
 * - `idle`: nothing in flight
 */
export type StreamPhase = "idle" | "sending" | "waiting" | "thinking" | "writing";

/** What the start event told us about the current request. */
export interface StreamMeta {
  model: string;
  provider: string;
  /** The user's transcript scope ("Last 5 min"), null for the action default. */
  scopeLabel: string | null;
  /** Transcript lines sent: new lines on the Claude session path, lines in the window otherwise. */
  newLines: number | null;
  /** The Claude session that answers; null on the stateless path. */
  sessionKey: string | null;
}

/** Optional start-event details for `startStream`. */
export interface StreamStartDetails extends Partial<Omit<StreamMeta, "model" | "provider">> {
  requestId?: string | null;
  withSources?: boolean;
}

interface StreamState {
  // Current stream
  isStreaming: boolean;
  currentContent: string;
  _rawContent: string; // unfiltered content (includes <think> tags)
  currentMode: IntelligenceMode | null;
  currentModel: string;
  currentProvider: string;
  currentSources: StreamSource[];
  /** What the answer is doing with your sources, oldest first. */
  currentActivity: SourceActivity[];
  /** Notes and tools the answer used so far, one chip each. */
  currentChips: SourceChip[];
  /** Quiet lines about sources that were not used, or only partly. */
  currentNotices: string[];
  error: string | null;
  latencyMs: number | null;

  // Progress of the current request
  phase: StreamPhase;
  /** Epoch ms the user acted (or the stream started, when not user-invoked). */
  requestStartedAt: number | null;
  /** Epoch ms the first visible words arrived. */
  firstTokenAt: number | null;
  streamMeta: StreamMeta | null;
  /** Request id of the user action awaiting its start event. */
  pendingRequestId: string | null;
  /** Request id of the answer streaming now (null when idle or unknown). */
  streamRequestId: string | null;
  /** The pills the user asked this request with (null for an answer that may not use sources). */
  requestSources: SourceToggles | null;
  /** The transcript lines the user picked for this request (null when none). */
  requestAbout: SelectionAbout | null;
  requestOrigin: LiveTurnOrigin | null;

  /** Id of the history entry shown as "Current" (null while streaming / none). */
  currentId: string | null;
  responseTab: ResponseTab;
  setResponseTab: (tab: ResponseTab) => void;
  /** Every answer of the meeting (newest first, capped) + pinned responses. */
  responseHistory: AIResponse[];
  pinnedResponses: AIResponse[];

  // Actions
  setStreaming: (streaming: boolean) => void;
  appendToken: (token: string) => void;
  /** A user action was invoked: show "Sending…" until its start event. No-op while streaming. */
  setPending: (mode: IntelligenceMode | string, requestId: string, sources?: SourceToggles, about?: SelectionAbout, origin?: LiveTurnOrigin) => void;
  /** The pending action failed before starting (only clears that request). */
  clearPending: (requestId: string) => void;
  /** Whether `requestId` is the request being sent or streamed now. */
  isRunning: (requestId: string) => boolean;
  /** When `requestId` ends, drop it: not kept in History, not left on screen. */
  discardRequest: (requestId: string) => void;
  confirmPreview: (requestId: string) => void;
  isDiscarded: (requestId: string) => boolean;
  /** Admission after the last await, including a stop before native registration. */
  canDispatch: (requestId: string) => boolean;
  canStart: (requestId: string) => boolean;
  setPhase: (phase: StreamPhase) => void;
  startStream: (mode: IntelligenceMode, model: string, provider: string, details?: StreamStartDetails) => void;
  setSources: (sources: StreamSource[]) => void;
  /**
   * A line about the sources of request `requestId`. It can arrive before that
   * request's `llm_stream_start`: it waits by request id until the stream starts.
   */
  addActivity: (requestId: string | null, activity: SourceActivity) => void;
  endStream: (latencyMs: number, cancelled?: boolean, firstTokenMs?: number | null) => void;
  setError: (error: string | null) => void;
  clearCurrent: () => void;
  pinResponse: (id: string) => void;
  unpinResponse: (id: string) => void;
  /** Meeting start: forget the previous meeting's answers, pins and request times. */
  resetForMeeting: () => void;
}

/** The panel and every action, including global shortcuts, refer to the same answer by id. */
export function displayedAnswer(state: StreamState): AIResponse | null {
  const id = state.responseTab === "current" ? state.currentId : state.responseTab.replace(/^(resp|pinned)-/, "");
  if (!id || (state.responseTab === "current" && state.error)) return null;
  return state.responseHistory.find((r) => r.id === id) ?? state.pinnedResponses.find((r) => r.id === id) ?? null;
}

/** Only completed answers advance a transcript window. Project the clock at
 * the click, retaining just identifiers and times while a decision queues. */
export function requestClock(state: StreamState) {
  const { isDiscarded } = state;
  const entries = state.responseHistory.filter((r) => !r.origin?.previewId).map(({ requestId, requestedAt, timestamp, mode }) =>
    ({ requestId, at: requestedAt ?? timestamp, mode }));
  return (): LastUserRequests => {
    if (!entries.length) return NO_USER_REQUESTS;
    const last: LastUserRequests = { anyAt: null, byMode: {} };
    for (const { requestId, at, mode } of entries) {
      if (requestId && isDiscarded(requestId)) continue;
      last.anyAt ??= at;
      last.byMode[mode] ??= at;
    }
    return last;
  };
}

const IDLE_PROGRESS = {
  phase: "idle" as StreamPhase,
  requestStartedAt: null,
  firstTokenAt: null,
  streamMeta: null,
  pendingRequestId: null,
  streamRequestId: null,
  requestSources: null,
  requestAbout: null,
  requestOrigin: null,
};

/** Requests to drop when they end (automatic answers NexQ stopped). */
const discarded = new Set<string>();

/** Activity that arrived before its request's stream started, by request id. */
const earlyActivity = new Map<string, SourceActivity[]>();
const EARLY_ACTIVITY_KEPT = 16;

type ActivityState = Pick<StreamState, "currentActivity" | "currentChips" | "currentNotices">;
const NO_ACTIVITY: ActivityState = { currentActivity: [], currentChips: [], currentNotices: [] };

/** `state` with `activity` taken in: a notice is a quiet line, anything else an activity line (and its chip). */
function withActivity(state: ActivityState, activity: SourceActivity): ActivityState {
  if (activity.kind === "notice") {
    const { currentActivity, currentChips, currentNotices } = state;
    if (currentNotices.includes(activity.label)) return { currentActivity, currentChips, currentNotices };
    return { currentActivity, currentChips, currentNotices: [...currentNotices, activity.label] };
  }
  return {
    // A chip-only activity adds no line: its line was shown when the call started.
    currentActivity: activity.chip_only ? state.currentActivity : [...state.currentActivity, activity],
    currentChips: activity.chip ? dedupeChips([...state.currentChips, activity.chip]) : state.currentChips,
    currentNotices: state.currentNotices,
  };
}

export const useStreamStore = create<StreamState>((set, get) => ({
  isStreaming: false,
  currentContent: "",
  _rawContent: "",
  currentMode: null,
  currentModel: "",
  currentProvider: "",
  currentSources: [],
  ...NO_ACTIVITY,
  error: null,
  latencyMs: null,
  ...IDLE_PROGRESS,
  currentId: null,
  responseTab: "current",
  setResponseTab: (responseTab) => set({ responseTab }),
  responseHistory: [],
  pinnedResponses: [],

  setStreaming: (streaming) => set({ isStreaming: streaming }),

  appendToken: (token) =>
    set((state) => {
      const raw = state._rawContent + token;
      const content = stripThinkTags(raw);
      const progress: Partial<StreamState> = {};
      if (state.firstTokenAt === null && content.trim().length > 0) {
        progress.firstTokenAt = Date.now();
        progress.phase = "writing";
      } else if (state.firstTokenAt === null && raw.trim().length > 0) {
        // Only <think> content so far.
        progress.phase = "thinking";
      }
      return { _rawContent: raw, currentContent: content, ...progress };
    }),

  setPending: (mode, requestId, sources, about, origin) => {
    if (origin?.parentId && !origin.previewId) {
      const { parentId } = origin;
      const parent = get().responseHistory.find((r) => r.requestId === parentId)
        ?? get().pinnedResponses.find((r) => r.requestId === parentId);
      if (parent?.origin?.previewId) origin = { ...origin, previewId: parent.origin.previewId };
    }
    // A second press while one is running or still sending is refused by the
    // backend; it must not take over the first request's progress.
    if (get().isStreaming || discarded.has(requestId)) return;
    if (get().phase === "sending") {
      // A capture may finish preparing an already reserved request.
      if (get().pendingRequestId === requestId && origin) set({ requestOrigin: origin });
      return;
    }
    set({
      phase: "sending",
      pendingRequestId: requestId,
      requestSources: sources ?? null,
      requestAbout: about ?? null,
      requestOrigin: origin ?? null,
      responseTab: "current",
      requestStartedAt: Date.now(),
      firstTokenAt: null,
      streamMeta: null,
      currentMode: mode as IntelligenceMode,
      currentContent: "",
      _rawContent: "",
      currentSources: [],
      ...NO_ACTIVITY,
      currentId: null,
      error: null,
    });
  },

  clearPending: (requestId) => {
    if (get().pendingRequestId !== requestId) return;
    set({ ...IDLE_PROGRESS, currentMode: get().isStreaming ? get().currentMode : null });
  },

  isRunning: (requestId) => {
    const state = get();
    return state.pendingRequestId === requestId || (state.isStreaming && state.streamRequestId === requestId);
  },

  canDispatch: (requestId) => get().pendingRequestId === requestId && !discarded.has(requestId),

  // The launcher mirrors streams requested by the overlay without its own click.
  canStart: (requestId) => {
    const state = get();
    return !state.isStreaming && !discarded.has(requestId)
      && (state.pendingRequestId === null || state.pendingRequestId === requestId);
  },
  isDiscarded: (id) => discarded.has(id),
  confirmPreview: (requestId) => set((state) => {
    const confirm = (origin: LiveTurnOrigin) =>
      origin.previewId === requestId ? { ...origin, previewId: undefined } : origin;
    const commit = (r: AIResponse) => r.origin?.previewId === requestId ? { ...r, origin: confirm(r.origin) } : r;
    return {
      requestOrigin: state.requestOrigin && confirm(state.requestOrigin),
      responseHistory: state.responseHistory.map(commit),
      pinnedResponses: state.pinnedResponses.map(commit),
    };
  }),
  discardRequest: (requestId) => {
    discarded.add(requestId);
    earlyActivity.delete(requestId);
    const state = get();
    // Invalidate completed continuations too. They may still carry a withdrawn
    // answer or image. Independent turns (and their pins) remain available.
    const all = [...state.responseHistory, ...state.pinnedResponses];
    const removed = new Set<string>();
    let before: number;
    do {
      before = removed.size;
      for (const { id, requestId: rid, origin } of all) {
        if ((rid && discarded.has(rid)) || (origin?.parentId && discarded.has(origin.parentId))
          || origin?.previewId === requestId) {
          if (rid) discarded.add(rid);
          removed.add(id);
        }
      }
    } while (removed.size !== before);
    if (!removed.size) return;
    const open = displayedAnswer(state);
    set({
      responseHistory: state.responseHistory.filter((r) => !removed.has(r.id)),
      pinnedResponses: state.pinnedResponses.filter((r) => !removed.has(r.id)),
      ...(open && removed.has(open.id) ? { responseTab: "current" as const } : {}),
      ...(state.currentId && removed.has(state.currentId)
        ? { currentId: null, currentContent: "", _rawContent: "", currentSources: [], ...NO_ACTIVITY }
        : {}),
    });
  },

  setPhase: (phase) => set({ phase }),

  startStream: (mode, model, provider, details = {}) => {
    const state = get();
    const fromClick =
      state.pendingRequestId !== null &&
      state.requestStartedAt !== null &&
      (details.requestId == null || details.requestId === state.pendingRequestId);
    // Lines about the sources that came before the start belong to this stream.
    const early = details.requestId ? earlyActivity.get(details.requestId) ?? [] : [];
    if (details.requestId) earlyActivity.delete(details.requestId);
    let activity: ActivityState = NO_ACTIVITY;
    for (const a of early) activity = withActivity(activity, a);
    set({
      isStreaming: true,
      currentContent: "",
      _rawContent: "",
      currentMode: mode,
      currentModel: model,
      currentProvider: provider,
      currentSources: [],
      ...activity,
      error: null,
      latencyMs: null,
      phase: "waiting",
      requestStartedAt: fromClick ? state.requestStartedAt : Date.now(),
      firstTokenAt: null,
      pendingRequestId: null,
      streamRequestId: details.requestId ?? null,
      requestOrigin: fromClick && state.requestOrigin
        ? { ...state.requestOrigin, ...(details.withSources ? { withSources: true } : {}) } : null,
      responseTab: "current",
      currentId: null,
      streamMeta: {
        model,
        provider,
        scopeLabel: details.scopeLabel ?? null,
        newLines: details.newLines ?? null,
        sessionKey: details.sessionKey ?? null,
      },
    });
  },

  setSources: (sources) => set({ currentSources: sources }),

  addActivity: (requestId, activity) => {
    if (!requestId) return;
    const state = get();
    if (state.isStreaming && state.streamRequestId === requestId) {
      set(withActivity(state, activity));
      return;
    }
    // Its stream has not started (or is not this window's): hold it by request id.
    const held = earlyActivity.get(requestId) ?? [];
    earlyActivity.delete(requestId);
    earlyActivity.set(requestId, [...held, activity]);
    while (earlyActivity.size > EARLY_ACTIVITY_KEPT) {
      const oldest = earlyActivity.keys().next().value;
      if (oldest === undefined) break;
      earlyActivity.delete(oldest);
    }
  },

  endStream: (latencyMs, cancelled = false, firstTokenMs) => {
    const state = get();
    // Strip <think> tags from the final stored content
    const content = stripThinkTags(state._rawContent);
    const now = Date.now();
    const started = state.requestStartedAt;
    const response: AIResponse = {
      id: crypto.randomUUID(),
      requestId: state.streamRequestId ?? undefined,
      content,
      mode: state.currentMode!,
      timestamp: now,
      requestedAt: started ?? now,
      pinned: false,
      model: state.currentModel,
      provider: state.currentProvider,
      latency_ms: latencyMs,
      sources: state.currentSources.length > 0 ? state.currentSources : undefined,
      source_chips: state.currentChips.length > 0 ? dedupeChips(state.currentChips) : undefined,
      source_notices: state.currentNotices.length > 0 ? state.currentNotices : undefined,
      total_ms: started !== null ? now - started : latencyMs,
      first_token_ms: firstTokenMs ?? (started !== null && state.firstTokenAt !== null ? state.firstTokenAt - started : undefined),
      scope_label: state.streamMeta?.scopeLabel ?? null,
      ...(state.requestAbout ? { about: state.requestAbout } : {}),
      ...(state.requestOrigin ? { origin: state.requestOrigin } : {}),
    };
    // A stream stopped before any words is nothing to keep, nor is one NexQ
    // stopped and asked to drop.
    const dropped = state.streamRequestId !== null && discarded.has(state.streamRequestId);
    // A partial manual stop can still be read on screen and in the log.
    // Never offer it to the next action as a completed turn.
    const keep = !cancelled && !dropped && content.trim().length > 0;
    if (!keep && state.streamRequestId) discarded.add(state.streamRequestId);

    set((s) => ({
      isStreaming: false,
      currentContent: dropped ? "" : content,
      ...(dropped ? { _rawContent: "", currentSources: [], ...NO_ACTIVITY } : {}),
      latencyMs: keep ? latencyMs : null,
      ...IDLE_PROGRESS,
      currentId: keep ? response.id : null,
      responseHistory: keep ? [response, ...s.responseHistory].slice(0, RESPONSE_HISTORY_CAP) : s.responseHistory,
    }));
  },

  setError: (error) => set({ error, isStreaming: false, ...IDLE_PROGRESS }),
  clearCurrent: () =>
    set({
      currentContent: "",
      _rawContent: "",
      currentMode: null,
      currentModel: "",
      currentProvider: "",
      currentSources: [],
      ...NO_ACTIVITY,
      error: null,
      latencyMs: null,
      currentId: null,
      responseTab: "current",
      ...IDLE_PROGRESS,
    }),

  pinResponse: (id) => {
    const state = get();
    const response = state.responseHistory.find((r) => r.id === id);
    if (response && !state.pinnedResponses.find((r) => r.id === id)) {
      set({
        pinnedResponses: [
          ...state.pinnedResponses,
          { ...response, pinned: true },
        ],
      });
    }
  },

  unpinResponse: (id) =>
    set((state) => ({
      pinnedResponses: state.pinnedResponses.filter((r) => r.id !== id),
    })),

  resetForMeeting: () => {
    discarded.clear();
    earlyActivity.clear();
    get().clearCurrent();
    set({ isStreaming: false, responseHistory: [], pinnedResponses: [] });
  },
}));
