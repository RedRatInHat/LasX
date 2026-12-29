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
import { useMeetingStore } from "../stores/meetingStore";
import type { IntelligenceMode, Meeting, TranscriptSegment } from "../lib/types";

let caps: AgentCapabilities | null;
const persisted = vi.hoisted(() => new Map<string, unknown>());
vi.mock("@tauri-apps/plugin-store", () => ({
  load: async () => ({
    get: async (key: string) => persisted.get(key),
    set: async (key: string, value: unknown) => { persisted.set(key, structuredClone(value)); },
    save: async () => {},
    onKeyChange: async () => () => {},
  }),
}));
const calls: Record<string, unknown>[] = [];
const line = (id: string, text = "Некс Кью, открой demo.cpp"): TranscriptSegment => ({
  id, text, speaker: "User", is_final: true, timestamp_ms: 20, confidence: 0.98,
});

it.each(["LasX", "Las X", "Лас Икс", "Ласикс", "NexQ", "Некс Кью"])("accepts %s only at the start of a final mic line", (word) => {
  const command = line("cmd", `${word}, explain the code`);
  expect(voiceTask(command)).toBe("explain the code");
  expect(voiceTask({ ...command, speaker: "Them" })).toBeUndefined();
  expect(voiceTask({ ...command, is_final: false })).toBeUndefined();
  expect(voiceTask({ ...command, pending_text: "partial" })).toBeUndefined();
  expect(voiceTask(line("later", "We use " + command.text))).toBeUndefined();
  expect(voiceTask(line("prefix", word + "yz, do it"))).toBeUndefined();
});

beforeEach(() => {
  caps = { assistant: ["inherit", "ask", "full"], autonomous: ["inherit", "ask", "review", "full"],
    inherited: "full" };
  mockWindows("overlay");
  useMeetingStore.getState().setActiveMeeting({ id: "m" } as Meeting);
  mockIPC((cmd, args) => {
    if (cmd === "live_agent_capabilities") return caps;
    if (cmd === "generate_assist") {
      calls.push(args as Record<string, unknown>);
      // Model a successful completion. Clearing a pending request alone
      // now models an actual cancellation before stream start.
      const { mode, requestId } = args as { mode: IntelligenceMode; requestId: string };
      const stream = useStreamStore.getState();
      stream.startStream(mode, "test", "codex_cli", { requestId });
      stream.appendToken("ok");
      stream.endStream(10);
    }
    return null;
  }, { shouldMockEvents: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  persisted.clear();
  useConfigStore.setState({ llmProvider: "codex_cli", _loaded: true, liveAgentPreferences: {} });
  useStreamStore.getState().resetForMeeting();
  useTranscriptStore.setState({ segments: [] });
  calls.length = 0;
});
afterEach(() => { cleanup(); useMeetingStore.getState().setActiveMeeting(null); vi.unstubAllGlobals(); });

async function choose(name: string) {
  fireEvent.click(screen.getByRole("button", { name: /Agent mode/ }));
  fireEvent.click(await screen.findByRole("button", { name: new RegExp("^" + name) }));
}

describe("live access in the overlay", () => {
  it("keeps Interview unchanged and rebinds the selected mode to the next meeting", async () => {
    const view = render(<LiveAgentButton meetingId="m" online remember />);
    await runYourAction("AskQuestion", "interview");
    expect(calls[0]).not.toHaveProperty("agent");
    useStreamStore.getState().resetForMeeting();
    await choose("Autonomous");
    expect(screen.getByText(/without prompting/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Enable full access" }));
    await runYourAction("AskQuestion", "edit");
    expect(calls[1].agent).toEqual({ mode: "autonomous", permission: "inherit", provider: "codex_cli", meetingId: "m", folder: null });
    await runYourAction("Assist", "request from selected speech");
    expect(calls[2].agent).toEqual(calls[1].agent);
    await runUserAction("Assist", "auto-answer");
    expect(calls[3]).not.toHaveProperty("agent");
    await runYourAction("Recap");
    expect(calls[4]).not.toHaveProperty("agent");
    useMeetingStore.getState().setActiveMeeting({ id: "next" } as Meeting);
    view.rerender(<LiveAgentButton meetingId="next" online remember />);
    expect(useLiveAgent.getState().access?.request).toEqual({ ...(calls[1].agent as object), meetingId: "next" });
    await runYourAction("Assist", "next meeting");
    expect(calls[5].agent).toMatchObject({ mode: "autonomous", permission: "inherit", meetingId: "next" });
  });

  it("checks the picked Assist model and keeps waiting work when reapplying identical rights", async () => {
    const probe = vi.fn((args: unknown) => caps);
    mockIPC((cmd, args) => cmd === "live_agent_capabilities" ? probe(args) : null, { shouldMockEvents: true });
    useMeetingStore.setState({ assistModel: { provider: "codex_cli", selected: "picked", pinnedRevision: "v1", effort: "low" } });
    render(<LiveAgentButton meetingId="m" online remember={false} />);
    await choose("Assistant");
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ assistModel: "picked" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const grant = useLiveAgent.getState().access?.request;
    expect(grant?.mode).toBe("assistant");
    await choose("Assistant");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(useLiveAgent.getState().access?.request).toBe(grant);
  });

  it("limits choices to the harness, resets access on provider changes and never invents fallback rights", async () => {
    render(<LiveAgentButton meetingId="m" online remember />);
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
    caps = { assistant: ["ask"], autonomous: [], inherited: null };
    act(() => useConfigStore.setState({ llmProvider: "codex_cli" }));
    expect(useLiveAgent.getState().access?.request).toMatchObject({ mode: "assistant", permission: "ask" });
  });

  it("restores explicit permissions and the folder, without carrying an outstanding approval or voice opt-in", async () => {
    const saved = { mode: "autonomous", permission: "full", folder: "/example/project" } as const;
    useConfigStore.setState({ liveAgentPreferences: { codex_cli: saved } });
    const view = render(<LiveAgentButton meetingId="first" online remember />);
    await act(() => emit("live_agent_approval", { meetingId: "first", id: "abc", details: "first only" }));
    expect(screen.getByText("first only")).toBeTruthy();
    view.rerender(<LiveAgentButton meetingId="second" online remember />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(useLiveAgent.getState().access).toEqual({
      request: { ...saved, meetingId: "second", provider: "codex_cli" }, voice: false,
    });
    expect(screen.getByRole("button", { name: /Agent mode.*Autonomous/ })).toBeTruthy();
  });

  it("disables unsupported saved rights instead of selecting a different grant", async () => {
    const saved = { mode: "assistant", permission: "review", folder: null } as const;
    useConfigStore.setState({ liveAgentPreferences: { codex_cli: saved } });
    render(<LiveAgentButton meetingId="m" online remember />);
    await waitFor(() => expect(useLiveAgent.getState().access).toBeNull());
    expect(screen.getByRole("button", { name: /Agent mode.*Interview/ })).toBeTruthy();
    expect(useConfigStore.getState().liveAgentPreferences.codex_cli).toEqual(saved);
  });

  it("keeps an explicit switch back to Interview after remounting", async () => {
    useConfigStore.setState({ liveAgentPreferences: {
      codex_cli: { mode: "assistant", permission: "full", folder: null },
    } });
    const view = render(<LiveAgentButton meetingId="m" online remember />);
    await choose("Interview");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(persisted.get("liveAgentPreferences")).toEqual({}));
    view.unmount();
    render(<LiveAgentButton meetingId="next" online remember />);
    expect(useLiveAgent.getState().access).toBeNull();
  });

  it("uses the saved selection on the first request after a cold start", async () => {
    persisted.set("llmProvider", "codex_cli");
    const first = render(<LiveAgentButton meetingId="one" online remember />);
    await choose("Assistant");
    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(screen.getByRole("option", { name: "Ask me" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(persisted.has("liveAgentPreferences")).toBe(true));
    first.unmount();
    useConfigStore.setState(useConfigStore.getInitialState());
    expect(useLiveAgent.getState().access).toBeNull();
    await useConfigStore.getState().loadConfig();
    useMeetingStore.getState().setActiveMeeting({ id: "two" } as Meeting);
    render(<LiveAgentButton meetingId="two" online remember />);
    await runYourAction("AskQuestion", "Where is the project?");
    expect(calls[0].agent).toEqual({
      mode: "assistant", permission: "ask", provider: "codex_cli", meetingId: "two", folder: null,
    });
  });

  it("ignores an old capability check when the next meeting has already opened", async () => {
    const ipc = await import("../lib/ipc");
    let finish!: (value: null) => void;
    const probe = vi.spyOn(ipc, "liveAgentCapabilities").mockImplementationOnce(
      () => new Promise<AgentCapabilities | null>((resolve) => { finish = resolve; }),
    );
    try {
      useConfigStore.setState({ liveAgentPreferences: {
        codex_cli: { mode: "assistant", permission: "ask", folder: null },
      } });
      const view = render(<LiveAgentButton meetingId="old" online remember />);
      view.rerender(<LiveAgentButton meetingId="new" online remember />);
      await act(async () => finish(null));
      expect(useLiveAgent.getState().access?.request).toMatchObject({ mode: "assistant", permission: "ask", meetingId: "new" });
    } finally {
      probe.mockRestore();
    }
  });

  it("does not load or change saved permissions in the launcher demo", async () => {
    useConfigStore.setState({ liveAgentPreferences: {
      codex_cli: { mode: "autonomous", permission: "full", folder: null },
    } });
    render(<LiveAgentButton meetingId="demo" online remember={false} />);
    expect(useLiveAgent.getState().access).toBeNull();
    await choose("Assistant");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(useConfigStore.getState().liveAgentPreferences.codex_cli?.mode).toBe("autonomous");
    expect(persisted.has("liveAgentPreferences")).toBe(false);
  });

  it("asks inside the overlay, keeps decisions separate and dismisses expired requests", async () => {
    render(<LiveAgentButton meetingId="m" online remember />);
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

  it("runs only fresh final phrases appended to the same microphone paragraph", async () => {
    render(<LiveAgentButton meetingId="m" online remember />);
    await choose("Assistant");
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const emitMic = async (text: string, final = true) => {
      await act(async () => useTranscriptStore.getState().updateInterimSegment({
        ...line("you_1_acc_0", text), is_final: final,
      }));
    };
    await emitMic("Начнём.");
    await emitMic("Начнём. Некс Кью, где", false);
    expect(calls).toHaveLength(0);
    await emitMic("Начнём. Некс Кью, где проект?");
    expect(calls.map((c) => c.customQuestion)).toEqual(["где проект?"]);
    useStreamStore.getState().clearPending(calls[0].requestId as string);
    await emitMic("Начнём.");
    await emitMic("Начнём. Некс Кью, где проект?");
    await emitMic("Начнём. Некс Кью, где проект? Спасибо.");
    await emitMic("Некс Кью, исправленная расшифровка");
    expect(calls.map((c) => c.customQuestion)).toEqual(["где проект?"]);
  });

  it("waits for a new mic phrase when voice is enabled mid-utterance", async () => {
    useTranscriptStore.setState({ segments: [{ ...line("mic"), is_final: false }] });
    render(<LiveAgentButton meetingId="m" online remember />);
    await choose("Assistant");
    fireEvent.click(screen.getByRole("switch"));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await act(async () => useTranscriptStore.getState().updateInterimSegment(line("mic")));
    expect(calls).toHaveLength(0);
    await act(async () => useTranscriptStore.getState().updateInterimSegment(
      line("mic", line("mic").text + " NexQ, explain the code"),
    ));
    expect(calls.map((c) => c.customQuestion)).toEqual(["explain the code"]);
  });

  it("only runs new confirmed voice requests from the mic after explicit opt-in, once per line", async () => {
    useTranscriptStore.setState({ segments: [line("old")] });
    const view = render(<LiveAgentButton meetingId="m" online remember />);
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
    expect(persisted.get("liveAgentPreferences")).toEqual({
      codex_cli: { mode: "assistant", permission: "inherit", folder: null },
    });
    view.rerender(<LiveAgentButton meetingId="new" online remember />);
    expect(useLiveAgent.getState().access?.voice).toBe(false);
  });
});
