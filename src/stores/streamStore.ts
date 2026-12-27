import { create } from "zustand";
import type { AIResponse, IntelligenceMode, LiveTurnOrigin, SelectionAbout, SourceActivity, SourceChip, SourceToggles, StreamSource } from "../lib/types";
import { dedupeChips } from "../lib/sourceChips";
import { stripThinkTags } from "../lib/utils";
import { MeetingTurns } from "./meetingTurns";
export { RESPONSE_HISTORY_CAP } from "./meetingTurns";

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
  turns: MeetingTurns;
  /** The previously displayed answer to show again on a manual stop. */
  returnTo: string | null;
  stopping: boolean;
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

export function requestClock(state: StreamState) {
  return state.turns.clock();
}

function previousTab(state: StreamState): ResponseTab {
  if (state.responseTab !== "current" || !state.returnTo) return state.responseTab;
  const id = state.returnTo;
  if (state.responseHistory.some((r) => r.id === id)) return `resp-${id}`;
  if (state.pinnedResponses.some((r) => r.id === id)) return `pinned-${id}`;
  return "current";
}

const IDLE_PROGRESS = {
  returnTo: null,
  stopping: false,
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
  turns: new MeetingTurns(),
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
      if (!state.isStreaming || (state.streamRequestId && state.turns.discarded(state.streamRequestId))) return state;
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
    const state = get();
    origin = state.turns.bind(origin);
    // A second press while one is running or still sending is refused by the
    // backend; it must not take over the first request's progress.
    if (state.isStreaming || state.turns.closed(requestId) || state.turns.missingSubject(origin)) return;
    if (get().phase === "sending") {
      // A capture may finish preparing an already reserved request.
      if (get().pendingRequestId === requestId && origin) set({ requestOrigin: origin });
      return;
    }
    set({
      phase: "sending",
      returnTo: displayedAnswer(state)?.id ?? null,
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
    const state = get();
    state.turns.reject(requestId);
    set({ ...IDLE_PROGRESS, currentMode: null, responseTab: previousTab(state) });
  },

  isRunning: (requestId) => {
    const state = get();
    return state.pendingRequestId === requestId || (state.isStreaming && state.streamRequestId === requestId);
  },

  canDispatch: (requestId) => {
    const state = get();
    return state.pendingRequestId === requestId && !state.stopping &&
      !state.turns.closed(requestId) && !state.turns.missingSubject(state.requestOrigin);
  },

  // The launcher mirrors streams requested by the overlay without its own click.
  canStart: (requestId) => {
    const state = get();
    return !state.isStreaming && !state.stopping && !state.turns.closed(requestId)
      && (state.pendingRequestId === null || state.pendingRequestId === requestId);
  },
  isDiscarded: (id) => get().turns.discarded(id),
  confirmPreview: (requestId) => set((state) => {
    state.turns.confirm(requestId);
    const origin = state.requestOrigin;
    return {
      ...state.turns.view(),
      requestOrigin: origin?.previewId === requestId ? { ...origin, previewId: undefined } : origin,
    };
  }),
  discardRequest: (requestId) => {
    const state = get();
    const open = displayedAnswer(state);
    state.turns.withdraw(requestId);
    const active = state.pendingRequestId ?? state.streamRequestId;
    const invalid = active && (active === requestId || state.turns.missingSubject(state.requestOrigin));
    if (invalid) state.turns.reject(active);
    const view = state.turns.view();
    const lost = (id?: string | null) => !!id && !view.responseHistory.some((r) => r.id === id) &&
      !view.pinnedResponses.some((r) => r.id === id);
    set({
      ...view,
      ...(lost(open?.id) ? { responseTab: "current" as const } : {}),
      // The native task can still own the slot while its end is in flight.
      // Release pixels and partial text immediately, retaining the dependency
      // so that late tokens and the terminal event cannot publish this turn.
      ...(invalid ? {
        requestOrigin: state.requestOrigin && { ...state.requestOrigin, snapshot: undefined, question: undefined },
        currentContent: "", _rawContent: "", currentSources: [], ...NO_ACTIVITY,
      } : {}),
      ...(lost(state.currentId)
        ? { currentId: null, currentContent: "", _rawContent: "", currentSources: [], ...NO_ACTIVITY }
        : {}),
    });
  },

  setPhase: (phase) => set({ phase }),

  startStream: (mode, model, provider, details = {}) => {
    const state = get();
    if (details.requestId && !state.canStart(details.requestId)) return;
    const fromClick =
      state.pendingRequestId !== null &&
      state.requestStartedAt !== null &&
      (details.requestId == null || details.requestId === state.pendingRequestId);
    // Lines about the sources that came before the start belong to this stream.
    const early = details.requestId ? state.turns.takeActivity(details.requestId) : [];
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
      returnTo: fromClick ? state.returnTo : displayedAnswer(state)?.id ?? null,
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
    if (state.turns.closed(requestId)) return;
    if (state.isStreaming && state.streamRequestId === requestId) {
      set(withActivity(state, activity));
      return;
    }
    state.turns.holdActivity(requestId, activity);
  },

  endStream: (latencyMs, cancelled = false, firstTokenMs) => {
    const state = get();
    if (!state.isStreaming) return;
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
    const dropped = (state.streamRequestId !== null && state.turns.discarded(state.streamRequestId))
      || state.turns.missingSubject(state.requestOrigin);
    const stopped = cancelled || state.stopping;
    const keep = !stopped && !dropped && content.trim().length > 0 && state.turns.complete(response);
    if (!keep && state.streamRequestId) state.turns.withdraw(state.streamRequestId);

    set({
      isStreaming: false,
      currentContent: dropped ? "" : content,
      ...(dropped ? { _rawContent: "", currentSources: [], ...NO_ACTIVITY } : {}),
      latencyMs: keep ? latencyMs : null,
      ...IDLE_PROGRESS,
      currentId: keep ? response.id : null,
      responseTab: stopped && !dropped ? previousTab(state) : state.responseTab,
      ...state.turns.view(),
    });
  },

  setError: (error) => {
    const state = get();
    const id = state.streamRequestId ?? state.pendingRequestId;
    if (id) state.turns.reject(id);
    set({ error, isStreaming: false, ...IDLE_PROGRESS });
  },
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
    const { turns, responseHistory } = get();
    const response = responseHistory.find((r) => r.id === id);
    if (!response) return;
    turns.pin(response, true);
    set(turns.view());
  },

  unpinResponse: (id) => {
    const { turns, pinnedResponses, responseTab } = get();
    const response = pinnedResponses.find((r) => r.id === id);
    if (!response) return;
    turns.pin(response, false);
    set({ ...turns.view(), ...(responseTab === "pinned-" + id ? { responseTab: "current" as const } : {}) });
  },

  resetForMeeting: () => {
    const turns = new MeetingTurns();
    set({
      turns, ...turns.view(), ...IDLE_PROGRESS, ...NO_ACTIVITY, isStreaming: false,
      currentContent: "", _rawContent: "", currentId: null, currentMode: null,
      currentModel: "", currentProvider: "", currentSources: [], latencyMs: null, error: null, responseTab: "current",
    });
  },
}));
