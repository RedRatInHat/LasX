import { useEffect, useMemo, useState } from "react";
import { getLiveAgentUsage } from "../lib/ipc";
import { onStreamEnd } from "../lib/events";
import { useAgentStore } from "../stores/agentStore";
import { useMeetingStore } from "../stores/meetingStore";
import { liveSessionsOf, scopeUsage } from "../lib/agentUsage";
import type { AgentSessionStatus, SessionUsage } from "../lib/types";

/** Live sessions of the active meeting, and their cumulative usage. */
export function useMeetingAgentUsage(): { sessions: AgentSessionStatus[]; usage: SessionUsage } {
  const meetingId = useMeetingStore((s) => s.activeMeeting?.id ?? null);
  const all = useAgentStore((s) => s.sessions);
  // A private turn has no pooled status row. Read the same cumulative counter
  // on mount and settlement. A slow reply must not roll back a later one.
  const [snapshot, setSnapshot] = useState<{ owner: string; usage: SessionUsage }>();
  useEffect(() => {
    if (!meetingId) return;
    let active = true;
    const refresh = async () => {
      const usage = await getLiveAgentUsage(meetingId).catch(() => undefined);
      if (active && usage) {
        setSnapshot((old) => old?.owner === meetingId && old.usage.requests > usage.requests
          ? old : { owner: meetingId, usage });
      }
    };
    const subscription = onStreamEnd((event) => {
      if (event.meeting_id === meetingId && !event.cancelled) void refresh();
    });
    // A failed listener must not hide the on-mount snapshot or reject cleanup.
    const subscribed = subscription.catch(() => undefined);
    void subscribed.then(() => { if (active) void refresh(); });
    return () => {
      active = false;
      void subscribed.then((off) => off?.());
    };
  }, [meetingId]);
  return useMemo(() => {
    const sessions = liveSessionsOf(all, meetingId);
    const usage = scopeUsage(sessions, snapshot?.owner === meetingId ? snapshot.usage : undefined);
    return { sessions, usage };
  }, [all, meetingId, snapshot]);
}
