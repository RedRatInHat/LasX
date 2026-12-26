import { liveImageTier, useLiveAgent } from "./liveAgent";
import i18n from "../i18n";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { isCliAgent, resolveListedModel } from "./cliAgents";
import { imageRefusal } from "./imageAttachments";
import { captureAssistSource } from "./ipc";
import { listen } from "@tauri-apps/api/event";
import type { AssistArea, ImageAttachment } from "./types";

interface AreaEdit {
  meetingId: string;
  previous: AssistArea;
  area: AssistArea | null;
}

function sameRect(a: AssistArea["crop"], b: AssistArea["crop"]) {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

/** Replacing the source object also invalidates an in-flight image of the old region. */
export function watchAssistAreaEdits() {
  return listen<AreaEdit>("assist_area_changed", ({ payload }) => {
    const { activeMeeting, assistSource } = useMeetingStore.getState();
    if (activeMeeting?.id !== payload.meetingId || assistSource?.kind !== "area") return;
    const current = assistSource.area;
    const { previous, area } = payload;
    if (current.display !== previous.display || !sameRect(current.monitor, previous.monitor)
      || !sameRect(current.crop, previous.crop)) return;
    useMeetingStore.setState({ assistSource: area ? { kind: "area", area } : null });
  });
}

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
