import { StrictMode } from "react";
import type { AssistArea } from "../lib/types";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/userAction", () => ({
  runUserAction: vi.fn(() => Promise.resolve()),
  actionLabel: (mode: string) => mode,
}));
vi.mock("../lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/ipc")>()),
  cancelGeneration: vi.fn(() => Promise.resolve()),
  readScreenText: vi.fn(),
  captureScreenUnderCursor: vi.fn(),
  listAssistWindows: vi.fn(),
  listAssistScreens: vi.fn(),
  previewAssistWindows: vi.fn(async () => []),
  setAssistOutline: vi.fn(async () => {}),
  captureAssistSource: vi.fn(),
  pickAssistArea: vi.fn(),
  pickWholeAssistArea: vi.fn(async () => {}),
  cancelScreenPicker: vi.fn(() => Promise.resolve()),
}));
const platform = vi.hoisted(() => ({ mac: false, hides: true }));
vi.mock("../lib/shortcutLabel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/shortcutLabel")>()),
  isMacPlatform: () => platform.mac,
}));
vi.mock("../lib/stealthSupport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/stealthSupport")>()),
  useStealthSupported: () => platform.hides,
}));
vi.mock("../lib/windows", () => ({ showMeetingOverlay: vi.fn(() => Promise.resolve()) }));

import { ModeButtons } from "./ModeButtons";
import { cancelGeneration, cancelScreenPicker, captureScreenUnderCursor, readScreenText, listAssistWindows, listAssistScreens, setAssistOutline, captureAssistSource, pickAssistArea, pickWholeAssistArea } from "../lib/ipc";
import { runUserAction } from "../lib/userAction";
import { useQuestionStore } from "../stores/questionStore";
import { useAIActionsStore } from "../stores/aiActionsStore";
import { useStreamStore } from "../stores/streamStore";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { useToastStore } from "../stores/toastStore";
import { DEFAULT_IMAGE_QUESTION } from "./sendAsk";
import { DEFAULT_HOTKEYS } from "../lib/hotkeys";

const button = (name: RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;

function automaticAnswerRunning() {
  useStreamStore.getState().startStream("Assist", "m", "p", { requestId: "auto-1" });
  useQuestionStore.getState().setAutoAnswer({
    requestId: "auto-1", segmentId: "line", question: "Why?", early: false, done: Promise.resolve(),
  });
  vi.mocked(cancelGeneration).mockImplementation(async () => {
    useStreamStore.getState().endStream(0, true);
    return true;
  });
}

beforeEach(() => {
  vi.mocked(runUserAction).mockClear();
  vi.mocked(runUserAction).mockImplementation(async (_, __, opts) => {
    // Complete the reserved capture just as the real request's terminal event would.
    if (opts?.request) useStreamStore.getState().clearPending(opts.request.id);
  });
  vi.mocked(cancelGeneration).mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  useStreamStore.getState().resetForMeeting();
  useQuestionStore.getState().clear();
  // A model's image capability is shared by the source picker and Ask.
  const { llmProvider, cliAgentConfigs, cliAgentModels } = useConfigStore.getInitialState();
  useConfigStore.setState({ llmProvider, cliAgentConfigs, cliAgentModels });
});

describe("the source beside Assist on Windows", () => {
  const windows = ["Editor", "Output", "Terminal", "Debug", "Hidden", "Browser"].map((title, i) => ({
    id: String(i), title, app: i === 5 ? "Web" : "IDE", group: i === 5 ? "web" : "dev", minimized: i === 4,
  }));
  const open = () => fireEvent.click(button(/^Settings for Assist/));
  const tab = (name: string) => screen.getByRole("tab", { name });
  const draw = () => act(async () => { fireEvent.click(tab("Area")); });
  const pendingPick = () => {
    let finish!: (result: AssistArea | null) => void;
    vi.mocked(pickAssistArea).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    return (area: AssistArea | null) => act(async () => { finish(area); });
  };
  const providerBefore = useConfigStore.getState().llmProvider;

  beforeEach(() => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0");
    useConfigStore.setState({ llmProvider: "codex_cli" });
    useMeetingStore.getState().setActiveMeeting({ id: "m1" } as never);
    vi.mocked(setAssistOutline).mockClear();
    vi.mocked(pickAssistArea).mockReset();
    vi.mocked(cancelScreenPicker).mockClear();
    vi.mocked(pickWholeAssistArea).mockClear();
    vi.mocked(listAssistWindows).mockResolvedValue(windows);
    vi.mocked(captureAssistSource).mockResolvedValue([{ media_type: "image/png", data: "AQ==" }]);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAIActionsStore.setState(useAIActionsStore.getInitialState());
    useConfigStore.setState({ llmProvider: providerBefore });
    useMeetingStore.getState().setActiveMeeting(null);
    vi.mocked(captureAssistSource).mockClear();
  });

  it("edits live settings without selecting a new area or sending a request", async () => {
    const save = vi.spyOn(useAIActionsStore.getState(), "saveConfigs").mockResolvedValue();
    const bounds = { left: 0, top: 0, right: 300, bottom: 200 };
    const source = { kind: "area" as const, area: { monitor: bounds, crop: bounds, display: "saved" } };
    useMeetingStore.setState({ assistSource: source });
    render(<ModeButtons />);
    await act(async () => { open(); });
    const toggle = () => screen.getByRole("switch", { name: "Auto-Answer" });
    const range = (name: string) => screen.getByRole("slider", { name });
    fireEvent.click(toggle());
    fireEvent.change(range("GigaAM silence"), { target: { value: "500" } });
    fireEvent.change(range("Answer delay"), { target: { value: "300" } });
    expect(useAIActionsStore.getState().configs.globalDefaults).toMatchObject({
      autoTrigger: true, gigaamSilenceMs: 500, autoAnswerDelayMs: 300,
    });
    fireEvent.click(button(/^Close$/));
    await act(async () => { open(); });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(range("GigaAM silence").getAttribute("aria-valuetext")).toBe("500 ms");
    expect(range("Answer delay").getAttribute("aria-valuetext")).toBe("300 ms");
    fireEvent.click(toggle());
    expect(useAIActionsStore.getState().configs.globalDefaults.autoTrigger).toBe(false);
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(pickAssistArea).not.toHaveBeenCalled();
    expect(captureAssistSource).not.toHaveBeenCalled();
    expect(runUserAction).not.toHaveBeenCalled();
    expect(useMeetingStore.getState().assistSource).toBe(source);
  });

  it("respects disabled question detection without disabling GigaAM timing", async () => {
    const { configs } = useAIActionsStore.getState();
    useAIActionsStore.setState({ configs: { ...configs, globalDefaults: { ...configs.globalDefaults, questionDetection: false } } });
    render(<ModeButtons />);
    await act(async () => { open(); });
    expect(screen.getByRole("switch", { name: "Auto-Answer" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("slider", { name: "GigaAM silence" }).hasAttribute("disabled")).toBe(false);
  });

  it("only the main button sends, and disabling restores ordinary Assist", async () => {
    render(<ModeButtons />);
    open();
    expect(tab("Window").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(await screen.findByRole("button", { name: "Editor" }));
    expect(captureAssistSource).not.toHaveBeenCalled();
    expect(runUserAction).not.toHaveBeenCalled();
    expect(useMeetingStore.getState().assistSource).toBeNull();
    fireEvent.click(button(/^Apply$/));
    expect(button(/^Settings for Assist/).textContent).toContain("Window");
    fireEvent.click(button(/^Assist/));
    await waitFor(() => expect(runUserAction).toHaveBeenCalledWith("Assist", undefined, expect.objectContaining({
      images: [{ media_type: "image/png", data: "AQ==" }],
    })));
    expect(captureAssistSource).toHaveBeenCalledWith({ kind: "window", window: windows[0] });
    expect(screen.queryByLabelText("Ask a question")).toBeNull();
    open();
    fireEvent.click(button(/^Stop screenshots$/));
    fireEvent.click(button(/^Assist/));
    await waitFor(() => expect(runUserAction).toHaveBeenCalledTimes(2));
    expect(captureAssistSource).toHaveBeenCalledTimes(1);
    expect(useMeetingStore.getState().assistSource).toBeNull();
  });

  it("a failed screenshot restores the picked transcript lines for retry", async () => {
    const { useTranscriptStore } = await import("../stores/transcriptStore");
    useTranscriptStore.setState({
      segments: [{ id: "a", text: "Why?", speaker: "Them", timestamp_ms: 1000, is_final: true, confidence: 1 }],
      selectedSegmentIds: ["a"],
    });
    useMeetingStore.setState({ assistSource: { kind: "window", window: windows[0] } });
    vi.mocked(captureAssistSource).mockRejectedValueOnce(new Error("closed"));
    render(<ModeButtons />);
    await act(async () => { fireEvent.click(button(/^Assist/)); });
    expect(runUserAction).not.toHaveBeenCalled();
    expect(useTranscriptStore.getState().selectedSegmentIds).toEqual(["a"]);
    act(() => useTranscriptStore.getState().clearSegments());
  });

  it("keeps help available and lets you cancel a filtered gallery without changing the active source", async () => {
    const source = { kind: "window" as const, window: windows[0] };
    useMeetingStore.setState({ assistSource: source });
    render(<ModeButtons />);
    open();
    expect(button(/^About Screen for Assist$/)).toBeTruthy();
    expect(tab("Window").getAttribute("aria-selected")).toBe("true");
    expect((await screen.findByRole("button", { name: "Editor" })).getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(tab("Window"), { key: "ArrowRight" });
    expect(tab("Application").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(button(/^Find a window or app$/));
    const search = screen.getByRole("searchbox");
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "term" } });
    fireEvent.click(await screen.findByRole("button", { name: "Terminal" }));
    expect(screen.getByRole("status").textContent).toBe("1 / 3");
    fireEvent.click(button(/^Cancel$/));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useMeetingStore.getState().assistSource).toBe(source);
    expect(captureAssistSource).not.toHaveBeenCalled();
  });

  it("checks up to three windows of the same app and never adds unselected ones", async () => {
    render(<ModeButtons />);
    open();
    fireEvent.click(tab("Application"));
    fireEvent.click(await screen.findByRole("button", { name: "Browser" }));
    fireEvent.click(button(/^Editor$/));
    expect(button(/^Browser$/).getAttribute("aria-pressed")).toBe("false");
    expect(button(/^Hidden/).disabled).toBe(true);
    fireEvent.click(button(/^Terminal$/));
    fireEvent.click(button(/^Output$/));
    expect(button(/^Debug$/).disabled).toBe(true);
    fireEvent.click(button(/^Output$/));
    fireEvent.click(button(/^Apply/));
    expect(useMeetingStore.getState().assistSource).toEqual({ kind: "application", windows: [windows[0], windows[2]] });
    expect(captureAssistSource).not.toHaveBeenCalled();
  });

  it("only applies the confirmed display, without its preview, and clears the area border", async () => {
    const crop = { left: 0, top: 0, right: 800, bottom: 1200 };
    const area = { monitor: { ...crop, left: -800, right: 0 }, crop, display: "vertical" };
    useMeetingStore.setState({ assistSource: { kind: "area", area } });
    vi.mocked(listAssistScreens).mockResolvedValue([
      { area: { monitor: crop, crop, display: "other" }, preview: null },
      { area, preview: "data:image/png;base64,AAAA" },
    ]);
    render(<ModeButtons />);
    open();
    fireEvent.click(tab("Entire screen"));
    const tile = await screen.findByRole("button", { name: "Screen 2" });
    expect(tile.querySelector("img")?.src).toBe("data:image/png;base64,AAAA");
    expect(button(/^Apply$/).disabled).toBe(true);
    fireEvent.click(tile);
    expect(setAssistOutline).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(button(/^Apply$/)); });
    expect(setAssistOutline).toHaveBeenCalledWith("m1", null, "Turn off");
    expect(useMeetingStore.getState().assistSource).toEqual({ kind: "screen", area, number: 2 });
    expect(captureAssistSource).not.toHaveBeenCalled();
    fireEvent.click(button(/^Assist/));
    await waitFor(() => expect(captureAssistSource).toHaveBeenCalledWith({ kind: "screen", area, number: 2 }));
  });

  it("opens area selection once on tab entry, keeps the gallery usable and rejects late results", async () => {
    const finish = pendingPick();
    render(<StrictMode><ModeButtons /></StrictMode>);
    open();
    await draw();
    expect(pickAssistArea).toHaveBeenCalledTimes(1);
    expect(tab("Area").getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("button", { name: "Select area" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    fireEvent.keyDown(tab("Area"), { key: "Enter" });
    expect(pickWholeAssistArea).toHaveBeenCalledOnce();
    fireEvent.click(tab("Application"));
    expect(cancelScreenPicker).toHaveBeenCalledWith({ assistOnly: true });
    const bounds = { left: 0, top: 0, right: 100, bottom: 80 };
    await finish({ monitor: bounds, crop: bounds, display: "late" });
    expect(tab("Application").getAttribute("aria-selected")).toBe("true");
    expect(setAssistOutline).not.toHaveBeenCalled();
    expect(useMeetingStore.getState().assistSource).toBeNull();
  });

  it("cancels on close and waits for the old picker before reopening", async () => {
    const finish = pendingPick();
    const finishAgain = pendingPick();
    const view = render(<ModeButtons />);
    open();
    await draw();
    fireEvent.click(button(/^Cancel$/));
    expect(cancelScreenPicker).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    open();
    await draw();
    expect(pickAssistArea).toHaveBeenCalledTimes(1);
    await finish(null);
    expect(pickAssistArea).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(cancelScreenPicker).toHaveBeenCalledTimes(2);
    await finishAgain(null);
    expect(setAssistOutline).not.toHaveBeenCalled();
  });

  it("stops drawing when the overlay is hidden without a React unmount", async () => {
    const finish = pendingPick();
    render(<ModeButtons />);
    open();
    await draw();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    expect(cancelScreenPicker).toHaveBeenCalledWith({ assistOnly: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    await finish(null);
    expect(setAssistOutline).not.toHaveBeenCalled();
  });

  it("keeps a saved area while switching to display previews by keyboard", async () => {
    const crop = { left: 0, top: 0, right: 120, bottom: 90 };
    const area = { monitor: crop, crop, display: "saved" };
    const saved = { kind: "area" as const, area };
    useMeetingStore.setState({ assistSource: saved });
    const finish = pendingPick();
    vi.mocked(listAssistScreens).mockClear().mockResolvedValue([{ area, preview: null }]);
    render(<StrictMode><ModeButtons /></StrictMode>);
    await act(async () => { open(); });
    expect(pickAssistArea).not.toHaveBeenCalled();
    await draw();
    expect(pickAssistArea).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(tab("Area"), { key: "ArrowLeft" });
    expect(cancelScreenPicker).toHaveBeenCalledTimes(1);
    expect(listAssistScreens).not.toHaveBeenCalled();
    await finish(null);
    expect(await screen.findByRole("button", { name: "Screen 1" })).toBeTruthy();
    expect(useMeetingStore.getState().assistSource).toBe(saved);
    expect(setAssistOutline).not.toHaveBeenCalled();
  });

  it("keeps the old source if the system cannot protect the new frame", async () => {
    const bounds = { left: 0, top: 0, right: 400, bottom: 200 };
    const original = { kind: "window" as const, window: windows[0] };
    useMeetingStore.setState({ assistSource: original });
    vi.mocked(pickAssistArea).mockResolvedValueOnce({ monitor: bounds, crop: bounds, display: "screen" });
    vi.mocked(setAssistOutline).mockRejectedValueOnce(new Error("protection refused"));
    render(<ModeButtons />);
    open();
    await draw();
    expect(useMeetingStore.getState().assistSource).toBe(original);
    expect(captureAssistSource).not.toHaveBeenCalled();
  });

  it("retains only the bounds after picking an area and leaves the old choice on cancel", async () => {
    const bounds = { left: 0, top: 0, right: 100, bottom: 80 };
    const area = { monitor: bounds, crop: bounds, display: "screen" };
    vi.mocked(pickAssistArea).mockResolvedValueOnce(area).mockResolvedValueOnce(null);
    render(<ModeButtons />);
    open();
    await draw();
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => { open(); });
    expect(pickAssistArea).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(button(/^Change area$/)); });
    expect(pickAssistArea).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(setAssistOutline).toHaveBeenCalledTimes(1);
    expect(setAssistOutline).toHaveBeenCalledWith("m1", area, "Turn off");
    expect(useMeetingStore.getState().assistSource).toEqual({ kind: "area", area });
    expect(runUserAction).not.toHaveBeenCalled();
    fireEvent.click(button(/^Assist/));
    await waitFor(() => expect(captureAssistSource).toHaveBeenCalledWith({ kind: "area", area }));
  });
});

describe("ModeButtons Ask box with a pasted image", () => {
  const input = () => screen.getByLabelText("Ask a question") as HTMLTextAreaElement;
  const openAsk = () => fireEvent.click(button(/^Ask/));
  const chips = () => screen.queryByRole("group", { name: "Attached images" });

  async function pasteImage(content = "a") {
    const file = new File([content], "shot.png", { type: "image/png" });
    fireEvent.paste(input(), {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
        getData: () => "",
      },
    });
    await screen.findByRole("group", { name: "Attached images" });
  }

  beforeEach(() => {
    useConfigStore.setState({ llmProvider: "claude_cli" });
    useToastStore.setState({ toasts: [] });
    vi.stubGlobal("createImageBitmap", async () => ({ width: 100, height: 100, close: () => {} }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a captured screenshot opens the Ask box with the image attached, and sends nothing", async () => {
    const { deliverScreenshot } = await import("../lib/screenCapture");
    render(<ModeButtons />);
    expect(screen.queryByLabelText("Ask a question")).toBeNull();
    act(() => deliverScreenshot(new File(["shot"], "screen.png", { type: "image/png" })));
    await screen.findByRole("group", { name: "Attached images" });
    expect(input()).toBeTruthy();
    expect(vi.mocked(runUserAction)).not.toHaveBeenCalled();
  });

  it("puts the cursor in the Ask box for a screenshot, also when the box was already open", async () => {
    const { deliverScreenshot } = await import("../lib/screenCapture");
    render(<ModeButtons />);
    openAsk();
    // Focus is somewhere else (the user clicked away, or the window was behind).
    input().blur();
    expect(document.activeElement).not.toBe(input());
    act(() => deliverScreenshot(new File(["shot"], "screen.png", { type: "image/png" })));
    await screen.findByRole("group", { name: "Attached images" });
    expect(document.activeElement).toBe(input());
  });

  it("takes a screenshot that arrived before the Ask box existed", async () => {
    const { SCREENSHOT_EVENT, deliverScreenshot } = await import("../lib/screenCapture");
    // Something (e.g. the overlay switching layouts) claimed it while the Ask box was on its way.
    const claim = (e: Event) => e.preventDefault();
    window.addEventListener(SCREENSHOT_EVENT, claim);
    deliverScreenshot(new File(["shot"], "screen.png", { type: "image/png" }));
    window.removeEventListener(SCREENSHOT_EVENT, claim);
    render(<ModeButtons />);
    await screen.findByRole("group", { name: "Attached images" });
    expect(input()).toBeTruthy();
  });

  it("keeps a screenshot taken while the question is on its way, and drops only what was sent", async () => {
    const { deliverScreenshot } = await import("../lib/screenCapture");
    let resolveAnswer!: () => void;
    vi.mocked(runUserAction).mockImplementationOnce(() => new Promise<void>((resolve) => (resolveAnswer = resolve)));
    render(<ModeButtons />);
    openAsk();
    fireEvent.change(input(), { target: { value: "what is this?" } });
    await pasteImage("sent");
    fireEvent.click(button(/^Send question/));
    await waitFor(() => expect(runUserAction).toHaveBeenCalled());
    expect(vi.mocked(runUserAction).mock.calls[0][2]).toMatchObject({ images: [{ media_type: "image/png", data: btoa("sent") }] });

    // A screenshot arrives while the answer is still pending.
    act(() => deliverScreenshot(new File(["shot"], "screen.png", { type: "image/png" })));
    await act(async () => resolveAnswer());

    const group = await screen.findByRole("group", { name: "Attached images" });
    const sources = [...group.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    expect(sources).toEqual([`data:image/png;base64,${btoa("shot")}`]);
  });

  it("says the Ask box opens later while the user's own answer is running, then shows the screenshot with the cursor in it", async () => {
    const { deliverScreenshot } = await import("../lib/screenCapture");
    useStreamStore.getState().startStream("AskQuestion", "m", "p", { requestId: "mine-1" });
    render(<ModeButtons />);
    act(() => deliverScreenshot(new File(["shot"], "screen.png", { type: "image/png" })));
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ message: "Screenshot added. Ask opens when this answer finishes.", type: "info" }),
    ]);
    expect(screen.queryByLabelText("Ask a question")).toBeNull();

    act(() => useStreamStore.getState().endStream(0));
    expect(await screen.findByRole("group", { name: "Attached images" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(input()));
  });

  it("refuses a screenshot when the running Ask request holds every image slot, with no false 'added'", async () => {
    const { deliverScreenshot } = await import("../lib/screenCapture");
    let resolveAnswer!: () => void;
    vi.mocked(runUserAction).mockImplementationOnce(() => new Promise<void>((resolve) => (resolveAnswer = resolve)));
    render(<ModeButtons />);
    openAsk();
    fireEvent.change(input(), { target: { value: "what are these?" } });
    for (const name of ["a", "b", "c"]) await pasteImage(name);
    await waitFor(() => expect(chips()!.querySelectorAll("img")).toHaveLength(3));
    fireEvent.click(button(/^Send question/));
    await waitFor(() => expect(runUserAction).toHaveBeenCalled());

    useToastStore.setState({ toasts: [] });
    act(() => deliverScreenshot(new File(["shot"], "screen.png", { type: "image/png" })));
    const messages = useToastStore.getState().toasts.map((t) => t.message);
    expect(messages).toEqual(["You can attach up to 3 images"]);
    expect(messages.join()).not.toMatch(/Screenshot added/);

    // Once the answer is in, its slots are free again.
    await act(async () => resolveAnswer());
    expect(chips()).toBeNull();
    act(() => deliverScreenshot(new File(["shot2"], "screen.png", { type: "image/png" })));
    expect(await screen.findByRole("group", { name: "Attached images" })).toBeTruthy();
  });

  it.each(["claude_cli", "codex_cli"] as const)("sends the default question with a pasted image via %s", async (llmProvider) => {
    useConfigStore.setState({ llmProvider });
    render(<ModeButtons />);
    openAsk();
    await pasteImage("a");
    fireEvent.click(button(/^Send question/));
    await waitFor(() =>
      expect(runUserAction).toHaveBeenCalledWith("AskQuestion", DEFAULT_IMAGE_QUESTION, expect.objectContaining({
        images: [{ media_type: "image/png", data: btoa("a") }],
      })),
    );
  });

  it("clears the text and the image once the answer came", async () => {
    render(<ModeButtons />);
    openAsk();
    fireEvent.change(input(), { target: { value: "what is this?" } });
    await pasteImage();
    fireEvent.click(button(/^Send question/));
    await waitFor(() => expect(runUserAction).toHaveBeenCalled());
    await act(async () => {});
    openAsk();
    expect(input().value).toBe("");
    expect(chips()).toBeNull();
  });

  it.each(["claude_cli", "codex_cli"] as const)("keeps the text and image when %s fails", async (llmProvider) => {
    useConfigStore.setState({ llmProvider });
    vi.mocked(runUserAction).mockRejectedValueOnce("Image request failed.");
    render(<ModeButtons />);
    openAsk();
    fireEvent.change(input(), { target: { value: "what is this?" } });
    await pasteImage();
    fireEvent.click(button(/^Send question/));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        "Image request failed.",
      ),
    );
    openAsk();
    expect(input().value).toBe("what is this?");
    expect(chips()).not.toBeNull();
  });

  it("doesn't show the images of a request that is still running", async () => {
    let finish!: () => void;
    vi.mocked(runUserAction).mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    render(<ModeButtons />);
    openAsk();
    await pasteImage();
    fireEvent.click(button(/^Send question/));
    await waitFor(() => expect(runUserAction).toHaveBeenCalled());
    openAsk();
    expect(chips()).toBeNull();
    await act(async () => finish());
    expect(chips()).toBeNull();
  });

  it("starts each meeting with an empty Ask box", async () => {
    useMeetingStore.setState({ activeMeeting: { id: "m1" } as never });
    render(<ModeButtons />);
    openAsk();
    fireEvent.change(input(), { target: { value: "left over" } });
    await pasteImage();
    act(() => useMeetingStore.setState({ activeMeeting: { id: "m2" } as never }));
    expect(screen.queryByLabelText("Ask a question")).toBeNull();
    openAsk();
    expect(input().value).toBe("");
    expect(chips()).toBeNull();
    act(() => useMeetingStore.setState({ activeMeeting: null }));
  });

  it("keeps keys pressed on a thumbnail's remove button from the meeting shortcuts", async () => {
    render(<ModeButtons />);
    openAsk();
    await pasteImage();
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    fireEvent.keyDown(screen.getByRole("button", { name: "Remove image 1" }), { key: " ", code: "Space" });
    expect(onWindowKey).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("button", { name: "Remove image 1" }), { key: "Escape" });
    expect(screen.queryByLabelText("Ask a question")).toBeNull();
    window.removeEventListener("keydown", onWindowKey);
  });

  it("names the paste shortcut only for compatible providers", () => {
    const { unmount } = render(<ModeButtons />);
    openAsk();
    expect(input().placeholder).toBe("Ask or paste a screenshot");
    unmount();
    useConfigStore.setState({ llmProvider: "openai" });
    render(<ModeButtons />);
    openAsk();
    expect(input().placeholder).toBe("Ask about the meeting…");
  });
});

describe("ModeButtons screen text", () => {
  const openAsk = () => fireEvent.click(button(/^Ask/));

  beforeEach(() => {
    useMeetingStore.setState({ activeMeeting: { id: "ocr-meeting" } as never });
    useToastStore.setState({ toasts: [] });
    vi.mocked(readScreenText).mockReset();
    vi.mocked(cancelScreenPicker).mockClear();
  });

  afterEach(() => useMeetingStore.setState({ activeMeeting: null }));

  const PICKER_HINT = "Drag to select an area · Enter for the whole screen · Esc to cancel";

  it("opens the area picker with its hint line in the user's language", async () => {
    vi.mocked(readScreenText).mockResolvedValue("text");
    render(<ModeButtons />);
    openAsk();
    fireEvent.click(button(/^Read screen text$/));
    await waitFor(() => expect(readScreenText).toHaveBeenCalledWith(PICKER_HINT));
  });

  it("leaves the draft and the toasts alone when the picker is cancelled, and can be used again", async () => {
    vi.mocked(readScreenText).mockResolvedValueOnce(null).mockResolvedValueOnce("second try");
    render(<ModeButtons />);
    openAsk();
    const input = screen.getByLabelText("Ask a question");
    fireEvent.change(input, { target: { value: "My draft" } });
    fireEvent.click(button(/^Read screen text$/));
    await waitFor(() => expect(readScreenText).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(button(/^Read screen text$/)).not.toBeDisabled());
    expect(input).toHaveValue("My draft");
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(runUserAction).not.toHaveBeenCalled();

    fireEvent.click(button(/^Read screen text$/));
    await waitFor(() => expect(input).toHaveValue("My draft\n\nsecond try"));
  });

  it("closes an open picker when the Ask box closes under it", async () => {
    vi.mocked(readScreenText).mockImplementation(() => new Promise(() => {}));
    render(<ModeButtons />);
    openAsk();
    fireEvent.click(button(/^Read screen text$/));
    expect(cancelScreenPicker).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText("Ask a question"), { key: "Escape" });
    await waitFor(() => expect(cancelScreenPicker).toHaveBeenCalledTimes(1));
  });

  it("appends recognized lines once to an editable draft without sending", async () => {
    vi.mocked(readScreenText).mockResolvedValue("first line\nsecond line");
    render(<ModeButtons />);
    openAsk();
    const input = screen.getByLabelText("Ask a question");
    fireEvent.change(input, { target: { value: "Please review" } });
    fireEvent.click(button(/^Read screen text$/));
    await waitFor(() => expect(input).toHaveValue("Please review\n\nfirst line\nsecond line"));
    expect(readScreenText).toHaveBeenCalledTimes(1);
    expect(runUserAction).not.toHaveBeenCalled();
  });

  it("drops a pending capture if the draft closes before OCR completes", async () => {
    let finish!: (text: string) => void;
    vi.mocked(readScreenText).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<ModeButtons />);
    openAsk();
    fireEvent.click(button(/^Read screen text$/));
    fireEvent.keyDown(screen.getByLabelText("Ask a question"), { key: "Escape" });
    openAsk();
    await act(async () => finish("discard me"));
    expect(screen.getByLabelText("Ask a question")).toHaveValue("");
    expect(runUserAction).not.toHaveBeenCalled();
  });

  it("says so when the text was trimmed to fit the draft, and stays quiet when it fit", async () => {
    vi.mocked(readScreenText).mockResolvedValue("x".repeat(1995));
    render(<ModeButtons />);
    openAsk();
    const input = screen.getByLabelText("Ask a question");
    fireEvent.change(input, { target: { value: "Review" } });
    fireEvent.click(button(/^Read screen text$/));
    await waitFor(() => expect((input as HTMLTextAreaElement).value.length).toBe(2000));
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ message: "Screen text was trimmed to fit the question box.", type: "info" }),
    ]);

    useToastStore.setState({ toasts: [] });
    vi.mocked(readScreenText).mockResolvedValue("short");
    fireEvent.change(input, { target: { value: "Review" } });
    fireEvent.click(button(/^Read screen text$/));
    await waitFor(() => expect(input).toHaveValue("Review\n\nshort"));
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});

describe("ModeButtons screenshot button", () => {
  const openAsk = () => fireEvent.click(button(/^Ask/));
  const NEED_PROVIDER = "Images work with Claude (subscription), Codex (subscription) or OpenCode. Choose one in Settings > LLM Providers.";

  beforeEach(() => {
    useMeetingStore.setState({ activeMeeting: { id: "shot-meeting" } as never });
    useToastStore.setState({ toasts: [] });
    vi.mocked(captureScreenUnderCursor).mockReset().mockResolvedValue(new Uint8Array([1]).buffer);
  });

  it.each([
    ["Windows and KDE Plasma 6.6+", false, true, /LasX's own windows are left out\.$/],
    ["macOS", true, true, /On macOS 14 or later, LasX's own windows are left out\.$/],
    ["other Linux desktops", false, false, /LasX's own windows can show in the picture\.$/],
  ])("the hover help says whether LasX is in the picture: %s", async (_name, mac, hides, text) => {
    Object.assign(platform, { mac, hides });
    useConfigStore.setState({ llmProvider: "claude_cli" });
    render(<ModeButtons />);
    openAsk();
    fireEvent.focus(button(/^Take screenshot$/));
    fireEvent.mouseEnter(button(/^Take screenshot$/));
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  afterEach(() => {
    Object.assign(platform, { mac: false, hides: true });
    useMeetingStore.setState({ activeMeeting: null });
    useConfigStore.setState({ llmProvider: "claude_cli" });
  });

  it.each(["claude_cli", "codex_cli"] as const)("enables screenshots for %s and takes the screenshot", async (llmProvider) => {
    useConfigStore.setState({ llmProvider });
    render(<ModeButtons />);
    openAsk();
    const shot = button(/^Take screenshot$/);
    expect(shot).not.toHaveAttribute("aria-disabled");
    fireEvent.click(shot);
    await waitFor(() => expect(captureScreenUnderCursor).toHaveBeenCalledTimes(1));
    expect(captureScreenUnderCursor).toHaveBeenCalledWith("Drag to select an area · Enter for the whole screen · Esc to cancel");
  });

  it("is visibly disabled with a model that can't read images, and the hover says why", async () => {
    useConfigStore.setState({ llmProvider: "openai" });
    render(<ModeButtons />);
    openAsk();
    const shot = button(/^Take screenshot$/);
    expect(shot).toHaveAttribute("aria-disabled", "true");
    // aria-disabled, not disabled: a disabled button gets no hover to explain itself.
    expect(shot).not.toBeDisabled();

    fireEvent.mouseEnter(shot);
    expect(await screen.findByText(NEED_PROVIDER)).toBeInTheDocument();

    // A click captures nothing and gives the same reason.
    fireEvent.click(shot);
    expect(captureScreenUnderCursor).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([NEED_PROVIDER]);
  });

  it.each(["opencode_cli", "codex_cli"] as const)("explains why a text-only %s model can't see images", (llmProvider) => {
    useConfigStore.setState({
      llmProvider,
      cliAgentConfigs: { [llmProvider]: { fast_model: "text-only" } } as never,
      cliAgentModels: { [llmProvider]: [{ value: "text-only", takes_images: false }] } as never,
    });
    render(<ModeButtons />);
    openAsk();
    expect(button(/^Take screenshot$/)).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button(/^Take screenshot$/));
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      "This model can't see images. Pick another model in Settings > LLM Providers.",
    ]);
  });

  it("never disables Read screen text", () => {
    useConfigStore.setState({ llmProvider: "openai" });
    render(<ModeButtons />);
    openAsk();
    expect(button(/^Read screen text$/)).not.toBeDisabled();
    expect(button(/^Read screen text$/)).not.toHaveAttribute("aria-disabled");
  });
});

describe("ModeButtons while an answer runs", () => {
  it("another action stops an automatic answer and runs", async () => {
    automaticAnswerRunning();
    render(<ModeButtons />);
    const recap = button(/^Recap/);
    expect(recap.disabled).toBe(false);

    fireEvent.click(recap);
    await waitFor(() => expect(runUserAction).toHaveBeenCalledWith("Recap", undefined, expect.objectContaining({ sources: expect.any(Object) })));
    expect(cancelGeneration).toHaveBeenCalledWith("auto-1");
  });

  it("stops the pending request before the first token and addresses only its owner", async () => {
    const state = useStreamStore.getState;
    state().setPending("Assist", "before-start", undefined, undefined, { meetingId: "m1" });
    render(<ModeButtons />);
    fireEvent.click(button(/^Assist/));
    expect(state().canDispatch("before-start")).toBe(false);
    expect(cancelGeneration).toHaveBeenCalledWith("before-start", "m1");
    await waitFor(() => expect(state().phase).toBe("idle"));
    expect(runUserAction).not.toHaveBeenCalled();
  });

  it("the running action's own button still just stops it", async () => {
    automaticAnswerRunning();
    render(<ModeButtons />);
    fireEvent.click(button(/^Assist/));
    await waitFor(() => expect(cancelGeneration).toHaveBeenCalled());
    expect(runUserAction).not.toHaveBeenCalled();
  });

  it("an answer you asked for keeps the other actions locked", () => {
    useStreamStore.getState().startStream("Assist", "m", "p", { requestId: "yours" });
    render(<ModeButtons />);
    expect(button(/^Recap/).disabled).toBe(true);
    fireEvent.click(button(/^Recap/));
    expect(runUserAction).not.toHaveBeenCalled();
    expect(cancelGeneration).not.toHaveBeenCalled();
  });
});

describe("ModeButtons hints follow the hotkey bindings", () => {
  afterEach(() => {
    useConfigStore.getState().setHotkeys(DEFAULT_HOTKEYS);
    useMeetingStore.setState({ activeMeeting: null });
    vi.restoreAllMocks();
  });

  it("shows the default keys, and a rebinding changes the name", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useMeetingStore.setState({ activeMeeting: { id: "hints" } as never });
    render(<ModeButtons />);
    expect(button(/^Assist/).getAttribute("aria-label")!).toContain("(Space)");
    expect(button(/^Recap/).getAttribute("aria-label")!).toContain("(4)");
    act(() => useConfigStore.getState().setHotkeys({ ...useConfigStore.getState().hotkeys, mode_assist: "Q" }));
    expect(button(/^Assist/).getAttribute("aria-label")!).toContain("Assist (Q)");
    expect(button(/^Assist/).getAttribute("aria-label")!).not.toContain("Space");
  });
});

describe("ModeButtons with transcript lines picked", () => {
  beforeEach(async () => {
    const { useTranscriptStore } = await import("../stores/transcriptStore");
    useTranscriptStore.getState().clearSegments();
    useTranscriptStore.setState({
      segments: [{ id: "a", text: "A question?", speaker: "Them", speaker_id: "them", timestamp_ms: 1000, is_final: true, confidence: 1 }],
      selectedSegmentIds: ["a"],
    });
  });
  afterEach(async () => {
    const { useTranscriptStore } = await import("../stores/transcriptStore");
    useTranscriptStore.getState().clearSegments();
  });

  it("an Assist click is about those lines, like the Assist key", () => {
    render(<ModeButtons />);
    fireEvent.click(button(/^Assist/));
    expect(vi.mocked(runUserAction).mock.calls[0][2]).toMatchObject({ about: { segmentIds: ["a"], count: 1 } });
    expect(vi.mocked(runUserAction).mock.calls[0][1]).toBeUndefined();
  });

  it("Recap stays about the meeting", () => {
    render(<ModeButtons />);
    fireEvent.click(button(/^Recap/));
    expect(vi.mocked(runUserAction).mock.calls[0][2]?.about).toBeUndefined();
  });

  it("the Ask key leaves the Ask box closed: the selection bar has its own", () => {
    render(<ModeButtons />);
    act(() => { window.dispatchEvent(new Event("nexq:toggle-ask-input")); });
    expect(screen.queryByLabelText("Ask a question")).toBeNull();
  });
});
