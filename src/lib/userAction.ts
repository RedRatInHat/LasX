// A user-invoked AI action (button, shortcut, Ask, detected question): the
// picked transcript scope is resolved and sent, the right panel shows
// "Sending…" at once, and a non-sticky scope goes back to the default.
// Background generations (summary, action items, bookmarks) call
// generateAssist directly and never carry a scope.

import { generateAssist } from "./ipc";
import { isBackendCode } from "./backendMessage";
import { settleLiveRequest } from "./liveStream";
import { resolveScope } from "./contextScope";
import { actionNameForMode } from "./actionNames";
import i18n from "../i18n";
import type { ImageAttachment, LiveDialogue, SelectionAbout, SourceToggles } from "./types";
import { useConfigStore } from "../stores/configStore";
import { requestToggles } from "../stores/assistSourcesStore";
import { beginLiveRequest, limitSources, LiveRequestError, selectLiveHistory, type LiveRequest } from "./liveRequest";
import { usesDisplayedContext } from "./liveAgent";
import { useStreamStore } from "../stores/streamStore";
import { useAIActionsStore } from "../stores/aiActionsStore";

/** The name the action row shows for `mode` ("F/U", a custom action's name...), in the interface language. */
export function actionLabel(mode: string): string {
  return actionNameForMode(useAIActionsStore.getState().configs.actions, mode, i18n.t.bind(i18n));
}

/**
 * Cancellation or failure rejects so a draft can be restored. A single id
 * follows the request from preparation through completion.
 */
export async function runUserAction(
  mode: string,
  customQuestion?: string,
  opts: {
    images?: ImageAttachment[];
    request?: LiveRequest;
    preview?: boolean;
    fromHistory?: boolean;
    /** Knowledge and Tools for this live action, including automatic Assist. */
    sources?: SourceToggles;
    /** Transcript lines the user picked for this request (the question is then what they typed about them). */
    about?: SelectionAbout;
  } = {},
): Promise<void> {
  const request = opts.request ?? beginLiveRequest(mode);
  const { provider } = request;
  // A replacement after a resumed line needs the newly committed branch.
  const history = request.automatic ? selectLiveHistory(mode, true) : request.history;
  const { meetingId } = history;
  const validate = () => request.validate(!!opts.images?.length);
  validate();
  if (mode !== request.mode) throw new LiveRequestError(i18n.t("images:assist.changed"));
  const config = useConfigStore.getState();
  const { setting, clock, at } = request.scope;
  const stream = useStreamStore.getState();
  const last = clock();
  const scope = resolveScope(setting, mode, actionLabel(mode), last, at);
  const requestId = request.id;
  // A second click cannot inherit another request’s pending slot.
  const busy = stream.isStreaming || (stream.phase === "sending" && stream.pendingRequestId !== requestId);

  // Send the owner even for a first turn. A selection starts a new subject.
  const turns = opts.about ? [] : history.turns;
  const parentId = turns[0]?.requestId;
  const derived = !opts.about && mode !== "AskQuestion" && usesDisplayedContext(mode);
  const dependsOnParent = !!parentId && (derived || !!opts.fromHistory ||
    (!!history.selected && usesDisplayedContext(mode) && !opts.images?.length));
  const dialogue: LiveDialogue | undefined = meetingId ? { meetingId, turns } : undefined;
  const ensureContext = () => {
    if (dependsOnParent && parentId && stream.isDiscarded(parentId)) {
      throw new LiveRequestError(i18n.t("backend:ai.chooseAnswer"));
    }
    // Remove revoked quotations up to the first broken edge. Losing a soft
    // reference must not cancel an unrelated pending question.
    if (dialogue) {
      const missing = turns.findIndex((t) => !!t.requestId && stream.isDiscarded(t.requestId));
      dialogue.turns = missing < 0 ? turns : turns.slice(0, missing);
      if (dialogue.turns[0]?.requestId) dialogue.subjectId = dialogue.turns[0].requestId;
      else delete dialogue.subjectId;
    }
    if (scope?.since_ms != null && resolveScope(setting, mode, actionLabel(mode), clock(), at)?.since_ms !== scope.since_ms) {
      throw new LiveRequestError(i18n.t("backend:ai.cancelled"));
    }
  };
  ensureContext();
  if (opts.fromHistory) {
    if (!dialogue?.turns[0]?.hadImages || history.snapshot?.provider !== provider || !opts.images?.length) {
      throw new LiveRequestError(i18n.t("images:assist.changed"));
    }
    dialogue.imageProvider = provider;
  }
  // A text-only continuation retains the original binding for a later question.
  const snapshot = opts.images?.length
    ? { provider, images: opts.images }
    : derived ? history.snapshot : undefined;
  const sources = opts.sources && limitSources(opts.sources, requestToggles(meetingId));
  stream.setPending(mode, requestId, sources, opts.about, meetingId
    ? { meetingId, question: customQuestion, parentId, dependsOnParent, snapshot, ...(opts.preview ? { previewId: requestId } : {}) }
    : undefined);
  // A one-off scope is used up by this action (not by a click the running
  // stream will refuse).
  if (config.contextScope === setting && !config.contextScopeSticky && setting.kind !== "default" && !busy) {
    config.setContextScope({ ...setting, kind: "default" });
  }

  try {
    await generateAssist(mode, customQuestion, {
      requestId,
      beforeInvoke: () => {
        validate();
        ensureContext();
        if (!useStreamStore.getState().canDispatch(requestId)) {
          throw new LiveRequestError(i18n.t(busy ? "backend:ai.generationRunning" : "backend:ai.cancelled"));
        }
        request.submitted();
        // Storage imports, screen capture and admission may all outlive a pill change.
        if (!sources) return;
        const allowed = limitSources(sources, requestToggles(meetingId));
        const pending = useStreamStore.getState();
        if (pending.pendingRequestId === requestId && (pending.requestSources?.library !== allowed.library
          || pending.requestSources?.tools !== allowed.tools)) {
          useStreamStore.setState({ requestSources: allowed });
        }
        return allowed;
      },
      ...(dialogue ? { dialogue } : {}),
      ...(request.agentTarget ? { agentTarget: request.agentTarget } : {}),
      // Only an explicitly bound request authorizes a live agent.
      ...(opts.request?.agent ? { agent: opts.request.agent } : {}),
      scope,
      images: opts.images,
      ...(sources ? { sources } : {}),
      ...(opts.about ? { selectedSegmentIds: opts.about.segmentIds } : {}),
    });
    if (request.sameMeeting() && useStreamStore.getState().isDiscarded(requestId)) {
      throw new LiveRequestError(i18n.t("backend:ai.cancelled"));
    }
  } catch (err) {
    if (request.sameMeeting()) settleLiveRequest(requestId, isBackendCode(err, "ai.cancelled") ? {
      kind: "cancelled", latencyMs: 0,
    } : {
      kind: "failed",
      message: typeof err === "string" ? err : err instanceof Error ? err.message : "Request failed",
    });
    throw err;
  }
}
