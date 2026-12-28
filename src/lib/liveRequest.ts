import i18n from "../i18n";
import { useConfigStore } from "../stores/configStore";
import { requestToggles } from "../stores/assistSourcesStore";
import { meetingClosing, meetingGuard, useMeetingStore } from "../stores/meetingStore";
export { meetingGuard } from "../stores/meetingStore";
import { displayedAnswer, requestClock, useStreamStore } from "../stores/streamStore";
import { isCliAgent, liveModel } from "./cliAgents";
import { DEFAULT_CONTEXT_SCOPE } from "./contextScope";
import { imageRefusal } from "./imageAttachments";
import { useLiveAgent, liveTier, requestForAction, targetsAnswer, usesDisplayedContext } from "./liveAgent";
import type { LiveDialogue, LiveTurnOrigin, SourceToggles } from "./types";

/** A projection of streamStore, not a second history. Only the selected turn
 * can lend its frames. The text turns are safe to send separately from them. */
export interface LiveHistory {
  meetingId?: string;
  turns: LiveDialogue["turns"];
  /** The user selected a history entry rather than following the live conversation. */
  selected?: boolean;
  snapshot?: LiveTurnOrigin["snapshot"];
}

export function selectLiveHistory(mode: string, automatic = false): LiveHistory {
  const meetingId = useMeetingStore.getState().activeMeeting?.id;
  if (!meetingId || (mode !== "Assist" && !usesDisplayedContext(mode))) {
    return { meetingId, turns: [] };
  }
  const state = useStreamStore.getState();
  const open = automatic ? null : displayedAnswer(state);
  const selected = !automatic && state.responseTab !== "current";
  // Selecting a head and selecting the depth are independent decisions. No
  // manual continuation can borrow the pixels of an answer behind another tab.
  const useSubject = !automatic && (selected || usesDisplayedContext(mode));
  const head = useSubject ? open?.requestId ?? open?.id : state.turns.confirmedHead();
  const turns = state.turns.branch(meetingId, head, targetsAnswer(mode), automatic);
  const snapshot = useSubject && open?.origin?.meetingId === meetingId && turns.length
    ? open.origin.snapshot : undefined;
  return { meetingId, turns, snapshot, selected };
}

export interface AskDraft {
  history: LiveHistory;
  fromHistory: boolean;
}

export class LiveRequestError extends Error {}

function assistSelection(mode: string) {
  return {
    choice: mode === "Assist" ? useMeetingStore.getState().assistModel : null,
    preferFast: mode === "Assist" && useConfigStore.getState().codexFastAssist,
  };
}

function recipient(tier: ReturnType<typeof liveTier>, { choice, preferFast }: ReturnType<typeof assistSelection>) {
  const { llmProvider, llmModel, cliAgentConfigs, cliAgentModels } = useConfigStore.getState();
  if (!isCliAgent(llmProvider)) return { key: JSON.stringify([llmProvider, llmModel]) };
  const selected = liveModel(llmProvider, tier, cliAgentConfigs?.[llmProvider], cliAgentModels?.[llmProvider],
    choice, preferFast);
  return {
    key: JSON.stringify([llmProvider, tier, selected.selected, selected.model?.value, selected.model?.resolved_model,
      selected.effort, selected.unavailable, selected.agentTarget]),
    agentTarget: selected.agentTarget,
    unavailable: selected.unavailable || (!!selected.pin && !selected.agentTarget),
  };
}

/** A later decision may narrow the captured permissions, never widen them. */
export function limitSources(allowed: SourceToggles, current: SourceToggles): SourceToggles {
  return { library: allowed.library && current.library, tools: allowed.tools && current.tools };
}

/** A question owns this grant for its entire revision, including timer resets.
 * No dialogue, model preference or pixels are retained by an idle card. */
export function liveGrant(mode: string, meetingId = useMeetingStore.getState().activeMeeting?.id) {
  const sameMeeting = meetingGuard({ meetingId });
  const agent = requestForAction(mode);
  const { llmProvider: provider } = useConfigStore.getState();
  const sameAccess = () => sameMeeting() && !meetingClosing(useMeetingStore.getState())
    && useConfigStore.getState().llmProvider === provider && agent === requestForAction(mode)
    && (!agent || (agent.meetingId === meetingId && agent.provider === provider));
  return { sameMeeting, sameAccess, agent, provider, sources: requestToggles(meetingId) };
}

/** Freeze the destination before queuing. Even Interview (no agent) is an
 * explicit choice. A new meeting or a new grant never inherits waiting work. */
export function beginLiveRequest(mode: string, options: { history?: LiveHistory; manual?: boolean; eligible?: () => boolean; allowed?: SourceToggles } = {}) {
  const automatic = !options.manual && mode === "Assist";
  const history = options.history ?? selectLiveHistory(mode, automatic);
  const { meetingId } = history;
  const { sameMeeting, sameAccess, agent, provider, sources: currentSources } = liveGrant(mode, meetingId);
  const { contextScope } = useConfigStore.getState();
  const scope = {
    setting: contextScope ?? DEFAULT_CONTEXT_SCOPE,
    clock: requestClock(useStreamStore.getState()),
    at: Date.now(),
  };
  const tier = liveTier(mode, agent);
  const selection = assistSelection(mode);
  const target = recipient(tier, selection);
  let phase: "queued" | "preparing" | "submitted" = "queued";
  let ownsPreparation: (() => boolean) | undefined;
  const sources = options.allowed ? limitSources(options.allowed, currentSources) : currentSources;
  const source = mode === "Assist" ? useMeetingStore.getState().assistSource : null;
  const isCurrent = () => sameAccess() && (options.eligible?.() ?? true)
    && (ownsPreparation?.() ?? true)
    && (mode !== "Assist" || source === useMeetingStore.getState().assistSource)
    && recipient(tier, phase === "queued" ? assistSelection(mode) : selection).key === target.key;
  const validate = (withImages = false) => {
    if (!isCurrent()) throw new LiveRequestError(i18n.t("images:assist.changed"));
    if (target.unavailable) throw new LiveRequestError(i18n.t("models:assist.unavailable"));
    if (withImages) {
      const refusal = imageRefusal(useConfigStore.getState(), tier, target.agentTarget?.selected);
      if (refusal) throw new LiveRequestError(refusal);
    }
  };
  // Changes in the picker after admission are for the next turn. The
  // provider, model catalogue, grant and capture source remain live guards.
  const admit = (withImages: boolean, owner?: () => boolean) => {
    ownsPreparation = owner;
    validate(withImages);
    phase = "preparing";
    if (mode !== "Assist" || !agent) return;
    const check = useLiveAgent.getState().check;
    if (check?.request !== agent) return;
    const selected = selection.choice?.provider === provider ? selection.choice.selected : undefined;
    if (check.selected !== selected) throw new LiveRequestError(i18n.t("models:assist.permissions"));
    return check.allowed;
  };
  const submitted = () => { phase = "submitted"; ownsPreparation = undefined; };
  const preparing = () => phase !== "submitted";
  return { id: crypto.randomUUID(), admit, submitted, preparing, automatic, agentTarget: target.agentTarget, mode, history, scope, provider, agent, source, sources, tier, sameMeeting, sameAccess, isCurrent, validate };
}

export type LiveRequest = ReturnType<typeof beginLiveRequest>;
