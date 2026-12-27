import i18n from "../i18n";
import { useConfigStore } from "../stores/configStore";
import { meetingGuard, useMeetingStore } from "../stores/meetingStore";
export { meetingGuard } from "../stores/meetingStore";
import { displayedAnswer, requestClock, useStreamStore } from "../stores/streamStore";
import { isCliAgent, resolveListedModel } from "./cliAgents";
import { DEFAULT_CONTEXT_SCOPE } from "./contextScope";
import { imageRefusal } from "./imageAttachments";
import { liveTier, requestForAction, targetsAnswer, usesDisplayedContext } from "./liveAgent";
import type { LiveDialogue, LiveTurnOrigin } from "./types";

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
  const head = useSubject ? open : state.turns.confirmedHead();
  if (head?.origin?.meetingId !== meetingId) return { meetingId, turns: [] };
  const turns: LiveHistory["turns"] = [];
  for (const row of state.turns.branch(head, targetsAnswer(mode))) {
    const { origin, content, requestId } = row;
    if (origin?.meetingId !== meetingId || !content.trim() || (automatic && origin.previewId)) break;
    turns.push({
      requestId, question: origin.question, answer: content, hadImages: !!origin.snapshot,
      ...(origin.withSources ? { withSources: true } : {}),
    });
  }
  const snapshot = open === head && usesDisplayedContext(mode) && turns.length
    ? head.origin.snapshot : undefined;
  return { meetingId, turns, snapshot, selected };
}

export interface AskDraft {
  history: LiveHistory;
  fromHistory: boolean;
}

export class LiveRequestError extends Error {}

function recipient(tier: ReturnType<typeof liveTier>) {
  const { llmProvider, llmModel, cliAgentConfigs, cliAgentModels } = useConfigStore.getState();
  if (!isCliAgent(llmProvider)) return { key: JSON.stringify([llmProvider, llmModel]) };
  const config = cliAgentConfigs?.[llmProvider];
  const selected = config?.[tier] ?? "";
  const effort = tier === "deep_model" ? config?.deep_effort : config?.fast_effort;
  const thinking = tier === "deep_model" ? config?.deep_thinking : config?.fast_thinking;
  const model = resolveListedModel(cliAgentModels?.[llmProvider], selected, llmProvider);
  const listed = llmProvider === "claude_cli" ? selected : model?.value;
  const agentTarget = config && effort !== undefined && thinking !== undefined
    ? { provider: llmProvider, selected, effort, thinking, listed } : undefined;
  return { key: JSON.stringify([llmProvider, tier, selected, listed, model?.resolved_model, effort, thinking]), agentTarget };
}

/** Freeze the destination before queuing. Even Interview (no agent) is an
 * explicit choice. A new meeting or a new grant never inherits waiting work. */
export function beginLiveRequest(mode: string, options: { history?: LiveHistory; manual?: boolean } = {}) {
  const automatic = !options.manual && mode === "Assist";
  const history = options.history ?? selectLiveHistory(mode, automatic);
  const { meetingId } = history;
  const sameMeeting = meetingGuard(history);
  const agent = requestForAction(mode);
  const { llmProvider: provider, contextScope } = useConfigStore.getState();
  const scope = {
    setting: contextScope ?? DEFAULT_CONTEXT_SCOPE,
    clock: requestClock(useStreamStore.getState()),
    at: Date.now(),
  };
  const tier = liveTier(mode, agent);
  const target = recipient(tier);
  const manualAssist = options.manual && mode === "Assist";
  const source = manualAssist ? useMeetingStore.getState().assistSource : null;
  const isCurrent = () => {
    const meeting = useMeetingStore.getState();
    return sameMeeting() && agent === requestForAction(mode)
      && (!agent || (agent.meetingId === meetingId && agent.provider === provider))
      && (!manualAssist || source === meeting.assistSource) && recipient(tier).key === target.key;
  };
  const validate = (withImages = false) => {
    if (!isCurrent()) throw new LiveRequestError(i18n.t("images:assist.changed"));
    if (withImages) {
      const refusal = imageRefusal(useConfigStore.getState(), tier);
      if (refusal) throw new LiveRequestError(refusal);
    }
  };
  return { id: crypto.randomUUID(), automatic, agentTarget: target.agentTarget, mode, history, scope, provider, agent, source, tier, sameMeeting, isCurrent, validate };
}

export type LiveRequest = ReturnType<typeof beginLiveRequest>;
