import { displayedAnswer, useStreamStore } from "../stores/streamStore";
import actions from "./liveActions.json";
import type { LiveDialogue } from "./types";

export function usesDisplayedContext(mode: string): boolean {
  return actions.answerActions.includes(mode) || actions.continuationActions.includes(mode);
}

/** A card may be open while Auto-Answer follows the actual conversation. */
export function selectLiveHistory(mode: string, automatic = false, selectedLines = false): LiveDialogue | undefined {
  const state = useStreamStore.getState();
  const { meetingId } = state.turns;
  if (!meetingId) return;
  const related = mode === "Assist" || usesDisplayedContext(mode);
  const head = automatic ? state.responseHistory[0] : displayedAnswer(state);
  const turns = selectedLines || !related ? [] : state.turns.branch(head?.id, actions.answerActions.includes(mode));
  return { meetingId, subjectId: turns[0]?.requestId, turns };
}
