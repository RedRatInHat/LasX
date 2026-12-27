import { emit } from "@tauri-apps/api/event";
import { useDemoStore } from "../demo/demoStore";
import { useMeetingStore } from "../stores/meetingStore";
import type { StopMeetingEvent, WindowMeetingEndedEvent } from "./types";

/** Only the addressed owner can drain and save. A window with no data
 * acknowledges this exact stop without claiming a save or resetting stores. */
export async function stopMeetingInWindow(window: string, command: StopMeetingEvent | null) {
  const state = useMeetingStore.getState();
  const id = command?.meetingId;
  if (id && !state.activeMeeting && !state.meetingStarting) {
    const ack: WindowMeetingEndedEvent = { window, idleFor: id, everyWindow: true };
    return emit("nexq:meeting_ended", ack);
  }
  if (id) {
    if (id !== state.activeMeeting?.id) return;
  } else if (id !== null || !useDemoStore.getState().isDemoActive) {
    return;
  }
  return state.endMeetingFlow({ everyWindow: true });
}
