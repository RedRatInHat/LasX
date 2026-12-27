import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { emit } from "@tauri-apps/api/event";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { EMPTY_USAGE } from "../lib/agentUsage";
import { useMeetingStore } from "../stores/meetingStore";
import type { Meeting, SessionUsage } from "../lib/types";
import { useMeetingAgentUsage } from "./useMeetingAgentUsage";

afterEach(() => {
  clearMocks();
  useMeetingStore.setState({ activeMeeting: null });
});

it("reads private CLI totals without a warm process and ignores reordered snapshots and other meetings", async () => {
  const reads: { id: string; finish: (usage: SessionUsage) => void }[] = [];
  mockIPC((cmd, args) => {
    if (cmd === "get_live_agent_usage") {
      return new Promise<SessionUsage>((finish) => reads.push({ id: (args as { meetingId: string }).meetingId, finish }));
    }
  }, { shouldMockEvents: true });
  const open = (id: string) => useMeetingStore.setState({ activeMeeting: { id } as Meeting });
  const complete = (id: string) => emit("llm_stream_end", { meeting_id: id, cancelled: false });
  open("a");
  const hook = renderHook(() => useMeetingAgentUsage());
  await waitFor(() => expect(reads).toHaveLength(1));
  await act(async () => { await complete("b"); await complete("a"); });
  expect(reads.map((r) => r.id)).toEqual(["a", "a"]);
  await act(async () => { reads[1].finish({ ...EMPTY_USAGE, requests: 2, input_tokens: 14 }); });
  await act(async () => { reads[0].finish({ ...EMPTY_USAGE, requests: 1, input_tokens: 7 }); });
  expect(hook.result.current.usage).toMatchObject({ requests: 2, input_tokens: 14 });
  await act(async () => { await complete("a"); open("b"); });
  await waitFor(() => expect(reads.map((r) => r.id)).toEqual(["a", "a", "a", "b"]));
  await act(async () => { reads[2].finish({ ...EMPTY_USAGE, requests: 3 }); });
  expect(hook.result.current.usage.requests).toBe(0);
  await act(async () => { reads[3].finish({ ...EMPTY_USAGE, requests: 1 }); });
  expect(hook.result.current.usage.requests).toBe(1);
  hook.unmount();
});
