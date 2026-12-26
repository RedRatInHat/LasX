import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emit, listen } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveAgentButton } from "./LiveAgentButton";
import { useConfigStore } from "../stores/configStore";
import { useStreamStore } from "../stores/streamStore";
import { useTranscriptStore } from "../stores/transcriptStore";
import { runYourAction } from "../lib/autoAnswer";
import { runUserAction } from "../lib/userAction";
import { useLiveAgent, voiceTask, type AgentCapabilities } from "../lib/liveAgent";
import type { TranscriptSegment } from "../lib/types";

let caps: AgentCapabilities | null;
const calls: Record<string, unknown>[] = [];
const line = (id: string, text = "Некс Кью, открой demo.cpp"): TranscriptSegment => ({
  id, text, speaker: "User", is_final: true, timestamp_ms: 20, confidence: 0.98,
});
beforeEach(() => {
  caps = { assistant: ["inherit", "ask", "full"], autonomous: ["inherit", "ask", "review", "full"],
    inherited: "full" };
  mockWindows("overlay");
  mockIPC((cmd, args) => {
    if (cmd === "live_agent_capabilities") return caps;
    if (cmd === "generate_assist") calls.push(args as Record<string, unknown>);
    return null;
  }, { shouldMockEvents: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  useConfigStore.setState({ llmProvider: "codex_cli" });
  useStreamStore.setState(useStreamStore.getInitialState());
  useTranscriptStore.setState({ segments: [] });
  calls.length = 0;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function choose(name: string) {
  fireEvent.click(screen.getByRole("button", { name: /Agent mode/ }));
  fireEvent.click(await screen.findByRole("button", { name: new RegExp("^" + name) }));
}

describe("live access in the overlay", () => {
  it("keeps Interview unchanged and only forwards agent access on deliberate Assist and Ask requests", async () => {
    const view = render(<LiveAgentButton meetingId="m" online />);
    await runYourAction("AskQuestion", "interview");
    expect(calls[0]).not.toHaveProperty("agent");
    useStreamStore.setState(useStreamStore.getInitialState());
    await choose("Autonomous");
    expect(screen.getByText(/without prompting/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Enable full access" }));
    await runYourAction("AskQuestion", "edit");
    expect(calls[1].agent).toEqual({ mode: "autonomous", permission: "inherit", provider: "codex_cli", meetingId: "m", folder: null });
    await runYourAction("Assist", "request from selected speech");
    expect(calls[2].agent).toEqual(calls[1].agent);
    await runUserAction("Assist", "auto-answer", { requestId: "auto" });
    expect(calls[3]).not.toHaveProperty("agent");
    await runYourAction("Recap");
    expect(calls[4]).not.toHaveProperty("agent");
    view.rerender(<LiveAgentButton meetingId="next" online />);
    expect(useLiveAgent.getState().access).toBeNull();
  });

  it("limits choices to the harness, resets access on provider changes and never invents fallback rights", async () => {
    render(<LiveAgentButton meetingId="m" online />);
    await choose("Assistant");
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.queryByRole("option", { name: "Auto-review" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Ask me" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(useLiveAgent.getState().access?.request.permission).toBe("ask");
    act(() => useConfigStore.setState({ llmProvider: "ollama" }));
    expect(useLiveAgent.getState().access).toBeNull();
    caps = null;
    fireEvent.click(screen.getByRole("button", { name: /Agent mode/ }));
    await screen.findByText(/supports Interview only/);
    expect(screen.queryByText("Autonomous")).toBeNull();
  });

  it("asks inside the overlay, keeps decisions separate and dismisses expired requests", async () => {
    render(<LiveAgentButton meetingId="m" online />);
    await choose("Autonomous");
    fireEvent.click(screen.getByRole("button", { name: "Enable full access" }));
    const received: boolean[] = [];
    const off = await listen<boolean>("agent-decision-123", ({ payload }) => { received.push(payload); });
    const request = { meetingId: "m", id: "123", details: "edit demo.cpp" };
    await act(() => emit("live_agent_approval", { ...request, meetingId: "other" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await act(() => emit("live_agent_approval", request));
    expect(screen.getByText("edit demo.cpp")).toBeTruthy();
    expect(received).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await waitFor(() => expect(received).toEqual([true]));
    await act(() => emit("live_agent_approval", { ...request, id: "124" }));
    await act(() => emit("live_agent_approval_closed", "124"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(received).toEqual([true]);
    off();
  });

  it("only runs new confirmed voice requests from the mic after explicit opt-in, once per line", async () => {
    useTranscriptStore.setState({ segments: [line("old")] });
    render(<LiveAgentButton meetingId="m" online />);
    await choose("Assistant");
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    act(() => useTranscriptStore.setState({ segments: [
      line("old"), { ...line("remote"), speaker: "Them" }, { ...line("a"), is_final: false },
    ] }));
    expect(calls).toHaveLength(0);
    act(() => useTranscriptStore.setState({ segments: [line("old"), line("a")] }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].customQuestion).toBe("открой demo.cpp");
    expect(calls[0].agent).toMatchObject({ mode: "assistant" });
    act(() => useTranscriptStore.setState({ segments: [line("a", "NexQ, edit"), line("b", "Example")] }));
    expect(calls).toHaveLength(1);
    expect(voiceTask({ ...line("x"), pending_text: "more" })).toBeUndefined();
  });
});
