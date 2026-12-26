// A user-invoked AI action (button, shortcut, Ask, detected question): the
// picked transcript scope is resolved and sent, the right panel shows
// "Sending…" at once, and a non-sticky scope goes back to the default.
// Background generations (summary, action items, bookmarks) call
// generateAssist directly and never carry a scope.

import { generateAssist } from "./ipc";
import { resolveScope, DEFAULT_CONTEXT_SCOPE } from "./contextScope";
import { actionNameForMode } from "./actionNames";
import i18n from "../i18n";
import type { ImageAttachment, LiveDialogue, SelectionAbout, SourceToggles } from "./types";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { displayedAnswer, useStreamStore } from "../stores/streamStore";
import { useAIActionsStore } from "../stores/aiActionsStore";

/** The name the action row shows for `mode` ("F/U", a custom action's name...), in the interface language. */
export function actionLabel(mode: string): string {
  return actionNameForMode(useAIActionsStore.getState().configs.actions, mode, i18n.t.bind(i18n));
}

// The history is the one already shown in the overlay. A fresh CLI process, a
// different model tier and a stateless provider all get the same reference.
function dialogueFor(mode: string, meetingId: string): LiveDialogue | undefined {
  const state = useStreamStore.getState();
  const open = displayedAnswer(state);
  const target = mode === "Shorten" || mode === "FollowUp";
  if (!target && mode !== "Assist" && mode !== "AskQuestion") return;
  const answers = target || state.responseTab !== "current"
    ? (open ? [open] : [])
    : state.responseHistory.slice(0, 4);
  const turns = answers.flatMap(({ origin, content }) => {
    if (origin?.meetingId !== meetingId || !content.trim()) return [];
    return [{ question: origin.question, answer: content, hadImages: origin.hadImages }];
  });
  return turns.length ? { meetingId, turns } : undefined;
}

/**
 * Resolves once the answer has finished (or was stopped); rejects when it
 * couldn't start (the code "ai.generationRunning" when another answer is running). `requestId` lets the
 * caller name the request, to stop exactly this one later.
 */
export async function runUserAction(
  mode: string,
  customQuestion?: string,
  opts: {
    requestId?: string;
    agent?: import("./liveAgent").AgentRequest;
    images?: ImageAttachment[];
    /**
     * The Notes / Tools pills when the user asks. Only an answer the user asked
     * for passes this; an automatic answer (Auto-Answer) never does.
     */
    sources?: SourceToggles;
    /** Transcript lines the user picked for this request (the question is then what they typed about them). */
    about?: SelectionAbout;
  } = {},
): Promise<void> {
  const config = useConfigStore.getState();
  const setting = config.contextScope ?? DEFAULT_CONTEXT_SCOPE;
  const stream = useStreamStore.getState();
  const scope = resolveScope(setting, mode, actionLabel(mode), stream.lastUserRequest, Date.now());
  const requestId = opts.requestId ?? crypto.randomUUID();
  // Another action is already on its way: the backend will refuse this one.
  const busy = stream.isStreaming || stream.phase === "sending";

  // Snapshot BEFORE setPending clears the visible answer and resets the tab.
  const meetingId = useMeetingStore.getState().activeMeeting?.id;
  const dialogue = meetingId && !opts.about ? dialogueFor(mode, meetingId) : undefined;
  stream.setPending(mode, requestId, opts.sources, opts.about, meetingId
    ? { meetingId, question: customQuestion, hadImages: !!opts.images?.length }
    : undefined);
  // A one-off scope is used up by this action (not by a click the running
  // stream will refuse).
  if (!config.contextScopeSticky && setting.kind !== "default" && !busy) {
    config.setContextScope({ ...setting, kind: "default" });
  }

  try {
    await generateAssist(mode, customQuestion, {
      requestId,
      ...(dialogue ? { dialogue } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
      scope,
      images: opts.images,
      ...(opts.sources ? { sources: opts.sources } : {}),
      ...(opts.about ? { selectedSegmentIds: opts.about.segmentIds } : {}),
    });
  } catch (err) {
    const store = useStreamStore.getState();
    store.clearPending(requestId);
    // The request failed after its stream started, and the backend's error event
    // didn't end it: don't leave the answer panel streaming forever.
    if (store.isStreaming && store.streamRequestId === requestId) {
      store.setError(typeof err === "string" ? err : err instanceof Error ? err.message : "Request failed");
    }
    throw err;
  }
}
