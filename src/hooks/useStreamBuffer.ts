// Sub-PRD 6: Subscribe to llm_token/stream_start/stream_end events
// Batch at 60fps via requestAnimationFrame

import { useEffect } from "react";
import { useMeetingStore } from "../stores/meetingStore";
import { liveStreamFor, settleLiveRequest } from "../lib/liveStream";
import { useStreamStore } from "../stores/streamStore";
import {
  onStreamStart,
  onStreamToken,
  onStreamEnd,
  onStreamSources,
  onStreamActivity,
  onStreamError,
  onStreamThinking,
} from "../lib/events";
import type { IntelligenceMode } from "../lib/types";

/** Generations for a past meeting stream into that meeting's view, never the live buffer. */
export const PAST_MEETING_MODES: ReadonlySet<string> = new Set([
  "MeetingSummary",
  "ActionItemsExtraction",
  "BookmarkSuggestions",
  "MeetingAsk",
]);

/**
 * Hook that subscribes to LLM streaming events from the Tauri backend
 * and updates the streamStore. Batches token updates at 60fps using
 * requestAnimationFrame for smooth rendering.
 */
export function useStreamBuffer() {
  const meetingId = useMeetingStore((s) => s.activeMeeting?.id);
  useEffect(() => {
    if (!meetingId) return;
    const stream = liveStreamFor(meetingId);
    const state = useStreamStore.getState;
    const unlisteners: Array<Promise<() => void>> = [];
    let frame: number | undefined;
    let buffer = "";
    const isActive = (id: string) => state().streamRequestId === id && state().isStreaming;
    const clearBuffer = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      buffer = "";
    };
    const flush = (id: string) => {
      if (buffer && stream.current() && isActive(id)) state().appendToken(buffer);
      clearBuffer();
    };

    unlisteners.push(
      onStreamStart((event) => {
        if (!stream.accepts(event) || PAST_MEETING_MODES.has(event.mode)) return;
        const store = state();
        if (!store.canStart(event.request_id)) return;
        clearBuffer();
        const clicked = store.pendingRequestId === event.request_id ? store.requestStartedAt : null;
        store.recordUserRequest(event.mode, clicked ?? Date.now());
        store.startStream(event.mode as IntelligenceMode, event.model, event.provider, {
          requestId: event.request_id,
          scopeLabel: event.scope_label ?? null,
          newLines: event.transcript_segments_count ?? null,
          sessionKey: event.session_key ?? null,
        });
      })
    );

    unlisteners.push(
      onStreamToken((event) => {
        if (!stream.accepts(event) || !isActive(event.request_id)) return;
        const id = event.request_id;
        buffer += event.token;
        frame ??= requestAnimationFrame(() => flush(id));
      })
    );

    unlisteners.push(
      onStreamEnd((event) => {
        if (!stream.finish(event)) return;
        if (isActive(event.request_id)) flush(event.request_id);
        settleLiveRequest(event.request_id, {
          kind: event.cancelled ? "cancelled" : "complete",
          latencyMs: event.latency_ms,
        });
      })
    );

    // The model is reasoning before it answers (Claude extended thinking).
    unlisteners.push(
      onStreamThinking((event) => {
        if (!stream.accepts(event) || !isActive(event.request_id)) return;
        const store = useStreamStore.getState();
        if (store.firstTokenAt === null) store.setPhase("thinking");
      })
    );

    // Subscribe to grounding sources (emitted before stream end, when web search is enabled)
    unlisteners.push(
      onStreamSources((event) => {
        if (!stream.accepts(event) || !isActive(event.request_id)) return;
        state().setSources(event.sources);
      })
    );

    // What the answer does with your sources. It can come before the start
    // event (a notice that sources were not used): the store holds it by request id.
    unlisteners.push(
      onStreamActivity((event) => {
        if (stream.accepts(event)) state().addActivity(event.request_id, event.activity);
      })
    );

    // Subscribe to stream errors
    unlisteners.push(
      onStreamError((event) => {
        if (!stream.finish(event)) return;
        if (isActive(event.request_id)) clearBuffer();
        settleLiveRequest(event.request_id, { kind: "failed", message: event.message });
      })
    );

    return () => {
      stream.dispose();
      clearBuffer();
      unlisteners.forEach((p) => p.then((unlisten) => unlisten()));
    };
  }, [meetingId]);
}
