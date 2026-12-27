import i18n from "../i18n";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { displayedAnswer, useStreamStore } from "../stores/streamStore";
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
  /** Only used locally to revoke a speculative answer after a draft opened. */
  requestIds?: (string | undefined)[];
  snapshot?: LiveTurnOrigin["snapshot"];
}

export function selectLiveHistory(mode: string): LiveHistory {
  const meetingId = useMeetingStore.getState().activeMeeting?.id;
  const target = targetsAnswer(mode);
  if (!meetingId || (mode !== "Assist" && !usesDisplayedContext(mode))) {
    return { meetingId, turns: [] };
  }
  const state = useStreamStore.getState();
  const open = displayedAnswer(state);
  const answers = target || state.responseTab !== "current"
    ? (open ? [open] : [])
    : state.responseHistory.slice(0, 4);
  const requestIds: LiveHistory["requestIds"] = [];
  const turns = answers.flatMap(({ origin, content, requestId }) => {
    if (origin?.meetingId !== meetingId || !content.trim()) return [];
    requestIds.push(requestId);
    return [{ question: origin.question, answer: content, hadImages: !!origin.snapshot }];
  });
  const snapshot = usesDisplayedContext(mode) && open?.origin?.meetingId === meetingId && answers[0] === open && open.content.trim()
    ? open.origin.snapshot : undefined;
  return { meetingId, turns, snapshot, requestIds };
}

export interface AskDraft {
  history: LiveHistory;
  fromHistory: boolean;
}

/** Only the originating meeting may consume the result or restore a draft. */
export function meetingGuard(history?: LiveHistory) {
  const id = history ? history.meetingId : useMeetingStore.getState().activeMeeting?.id;
  return () => useMeetingStore.getState().activeMeeting?.id === id;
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
    ? { selected, effort, thinking, listed } : undefined;
  return { key: JSON.stringify([llmProvider, tier, selected, listed, model?.resolved_model, effort, thinking]), agentTarget };
}

/** Freeze the destination before queuing. Even Interview (no agent) is an
 * explicit choice. A new meeting or a new grant never inherits waiting work. */
export function beginLiveRequest(mode: string, options: { history?: LiveHistory; manual?: boolean } = {}) {
  const history = options.history ?? selectLiveHistory(mode);
  const { meetingId } = history;
  const sameMeeting = meetingGuard(history);
  const agent = requestForAction(mode);
  const { llmProvider: provider, contextScope } = useConfigStore.getState();
  const scope = {
    setting: contextScope ?? DEFAULT_CONTEXT_SCOPE,
    last: useStreamStore.getState().lastUserRequest,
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
  return { id: crypto.randomUUID(), agentTarget: target.agentTarget, mode, history, scope, provider, agent, source, tier, sameMeeting, isCurrent, validate };
}

export type LiveRequest = ReturnType<typeof beginLiveRequest>;
