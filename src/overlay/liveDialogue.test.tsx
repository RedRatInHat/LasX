import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runYourAction } from "../lib/autoAnswer";
import { useLiveAgent } from "../lib/liveAgent";
import type { IntelligenceMode, LiveDialogue, Meeting } from "../lib/types";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { useStreamStore } from "../stores/streamStore";
import { AIResponsePanel } from "./AIResponsePanel";
import { ModeButtons } from "./ModeButtons";

const frame = { media_type: "image/png", data: "fixture-not-to-be-replayed" };
const capture = vi.fn(() => [frame]);
const sent: { mode: IntelligenceMode; requestId: string; dialogue?: LiveDialogue }[] = [];
const stream = useStreamStore.getState;
const oldProvider = useConfigStore.getState().llmProvider;

beforeEach(() => {
  mockWindows("overlay");
  mockIPC((cmd, args) => {
    if (cmd === "capture_assist_source") return capture();
    if (cmd === "generate_assist") sent.push(args as typeof sent[number]);
  }, { shouldMockEvents: true });
  useMeetingStore.getState().setActiveMeeting({ id: "m1" } as Meeting);
  useConfigStore.setState({ llmProvider: "codex_cli" });
  useLiveAgent.setState({ access: { voice: false, request: {
    provider: "codex_cli", meetingId: "m1", mode: "assistant", permission: "inherit", folder: null,
  } } });
  stream().resetForMeeting();
});

afterEach(() => {
  cleanup();
  stream().resetForMeeting();
  useLiveAgent.setState({ access: null });
  useMeetingStore.getState().setActiveMeeting(null);
  useConfigStore.setState({ llmProvider: oldProvider });
  capture.mockClear();
  sent.length = 0;
  clearMocks();
});

function finish(text: string) {
  const { mode, requestId } = sent[sent.length - 1];
  stream().startStream(mode, "model", "Codex", { requestId });
  stream().appendToken(text);
  stream().endStream(20);
}

it("shortens the open Assist screenshot answer, not a newer answer or a fresh capture", async () => {
  useMeetingStore.setState({ assistSource: {
    kind: "window", window: { id: "1", title: "Code", app: "IDE", group: "g", minimized: false },
  } });
  await runYourAction("Assist", "How does this work?");
  expect(sent[0]).toMatchObject({ images: [frame], agent: { mode: "assistant" } });
  finish("The variant stores one value.");
  useMeetingStore.setState({ assistSource: null });
  await runYourAction("AskQuestion", "Something else?");
  expect(sent[1].dialogue?.turns[0].answer).toBe("The variant stores one value.");
  finish("A different topic.");
  render(<><ModeButtons /><AIResponsePanel /></>);
  fireEvent.click(within(screen.getByRole("tablist")).getByRole("tab", { name: /Assist/ }));
  expect(screen.getByText("The variant stores one value.")).toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /^Short/ })); });
  expect(sent[2]).toMatchObject({ mode: "Shorten", dialogue: { meetingId: "m1", turns: [
    { question: "How does this work?", answer: "The variant stores one value.", hadImages: true },
  ] } });
  expect(sent[2]).not.toHaveProperty("agent");
  expect(sent[2]).not.toHaveProperty("images");
  expect(JSON.stringify(sent[2])).not.toContain(frame.data);
  expect(capture).toHaveBeenCalledTimes(1);
});

it("carries the current and pinned answer across modes but honors picked lines and meeting boundaries", async () => {
  await runYourAction("AskQuestion", "Explain", [frame]);
  finish("Snapshot one");
  const id = stream().currentId!;
  stream().pinResponse(id);
  useLiveAgent.setState({ access: null });
  await runYourAction("Shorten");
  expect(sent[1].dialogue?.turns[0].answer).toBe("Snapshot one");
  finish("Short version");
  stream().setResponseTab(`pinned-${id}`);
  await runYourAction("FollowUp");
  expect(sent[2].dialogue?.turns[0].answer).toBe("Snapshot one");
  finish("Questions");
  await runYourAction("FollowUp", undefined, undefined, { segmentIds: ["s"], count: 1 });
  expect(sent[3]).not.toHaveProperty("dialogue");
  finish("New answer");
  useMeetingStore.getState().setActiveMeeting({ id: "m2" } as Meeting);
  await runYourAction("AskQuestion", "Now?");
  expect(sent[4]).not.toHaveProperty("dialogue");
});
