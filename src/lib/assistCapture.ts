import { LiveRequestError, type LiveRequest } from "./liveRequest";
import i18n from "../i18n";
import { useMeetingStore } from "../stores/meetingStore";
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

/** A capture belongs to the same request before and after the native picker. */
export async function captureForRequest(request: LiveRequest, busy: boolean): Promise<ImageAttachment[]> {
  const { source: assistSource } = request;
  if (!assistSource) throw new LiveRequestError(i18n.t("images:assist.changed"));
  request.validate(true);
  if (busy) throw new LiveRequestError(i18n.t("backend:ai.generationRunning"));
  const images = await captureAssistSource(assistSource).catch(() => null);
  request.validate(true);
  const expected = assistSource.kind === "application" ? assistSource.windows.length : 1;
  if (!images?.length || images.length !== expected) {
    throw new LiveRequestError(i18n.t("images:assist.failed"));
  }
  return images;
}
