import { liveImageTier, useLiveAgent } from "./liveAgent";
import i18n from "../i18n";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { isCliAgent, resolveListedModel } from "./cliAgents";
import { imageRefusal } from "./imageAttachments";
import { captureAssistSource } from "./ipc";
import type { ImageAttachment } from "./types";

/** Callers restore the question card or the selected lines on a failed request. */
export class AssistCaptureError extends Error {}

function recipient() {
  const { llmProvider, cliAgentConfigs, cliAgentModels } = useConfigStore.getState();
  if (!isCliAgent(llmProvider)) return llmProvider;
  const tier = liveImageTier();
  const selected = cliAgentConfigs?.[llmProvider]?.[tier] ?? "";
  const model = resolveListedModel(cliAgentModels?.[llmProvider], selected, llmProvider);
  return [llmProvider, tier, selected, model?.resolved_model].join("\n");
}

/** Pin the target and recipient at the key press, even when an automatic answer has to stop first. */
export function prepareAssistCapture() {
  const { activeMeeting, assistSource } = useMeetingStore.getState();
  if (!activeMeeting || !assistSource) return null;
  const target = recipient();
  const access = useLiveAgent.getState().access;
  const ready = () => {
    const meeting = useMeetingStore.getState();
    // Restore nothing from the old meeting into its successor.
    if (meeting.activeMeeting?.id !== activeMeeting.id) return false;
    const refusal = imageRefusal(useConfigStore.getState(), liveImageTier());
    if (refusal) throw new AssistCaptureError(refusal);
    if (meeting.assistSource !== assistSource || useLiveAgent.getState().access !== access || recipient() !== target) {
      throw new AssistCaptureError(i18n.t("images:assist.changed"));
    }
    return true;
  };
  return async (busy: boolean): Promise<ImageAttachment[] | null> => {
    if (!ready()) return null;
    if (busy) throw new AssistCaptureError(i18n.t("backend:ai.generationRunning"));
    const images = await captureAssistSource(assistSource).catch(() => null);
    if (!ready()) return null;
    const expected = assistSource.kind === "application" ? assistSource.windows.length : 1;
    if (!images?.length || images.length !== expected) {
      throw new AssistCaptureError(i18n.t("images:assist.failed"));
    }
    return images;
  };
}
