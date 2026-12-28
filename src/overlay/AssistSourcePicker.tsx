import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { AppWindow, Check, ChevronDown, CircleOff, Layers, Monitor, RefreshCw, Scan, Search, X } from "lucide-react";
import { useT } from "../i18n";
import { useLiveImageTier } from "../lib/liveAgent";
import { imageRefusal, MAX_IMAGES } from "../lib/imageAttachments";
import { cancelScreenPicker, listAssistScreens, listAssistWindows, pickAssistArea, pickWholeAssistArea, previewAssistWindows, setAssistOutline } from "../lib/ipc";
import { screenPickerHint } from "../lib/screenCapture";
import type { AssistArea, AssistPreview, AssistScreen, AssistSource, AssistWindow } from "../lib/types";
import { cn } from "../lib/utils";
import { ASSIST_TIMING, useAIActionsStore } from "../stores/aiActionsStore";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { showToast } from "../stores/toastStore";
import { Button, Dialog, HelpTip, IconButton, Switch, Tooltip, TruncatedText } from "../ui";
import { ActionTip } from "./ActionTip";
import { CHIP_BASE } from "./chipStyles";

const icons = { window: AppWindow, application: Layers, screen: Monitor, area: Scan };
const tabs = ["window", "application", "screen", "area"] as const;
type Kind = AssistSource["kind"];

function description(source: AssistSource) {
  if (source.kind === "window") return source.window.app + " · " + source.window.title;
  if (source.kind === "application") return source.windows[0].app + " · " + source.windows.map((w) => w.title).join(", ");
  const { monitor, crop } = source.area;
  return `${crop.right - crop.left} × ${crop.bottom - crop.top} px · (${monitor.left + crop.left}, ${monitor.top + crop.top})`;
}

/** Global settings apply immediately. Only the screenshot draft belongs to the meeting. */
function AssistTiming() {
  const t = useT("images");
  const ai = useT("settings-ai");
  const defaults = useAIActionsStore((s) => s.configs.globalDefaults);
  const update = useAIActionsStore((s) => s.updateGlobalDefaults);
  const autoLabel = ai("behavior.autoAnswer.label");
  return (
    <div className="mb-2 grid grid-cols-2 items-center gap-x-4 gap-y-1 border-b border-border pb-2 min-[540px]:grid-cols-[auto_1fr_1fr] [@media(max-height:350px)]:mb-1 [@media(max-height:350px)]:gap-y-0 [@media(max-height:350px)]:pb-1">
      <div className="ui-meta col-span-2 flex items-center gap-1.5 font-medium min-[540px]:col-span-1">
        <Switch checked={defaults.autoTrigger} disabled={!defaults.questionDetection} aria-label={autoLabel}
          onChange={(autoTrigger) => update({ autoTrigger })} />
        {autoLabel}
        <HelpTip label={autoLabel} body={defaults.questionDetection
          ? ai("behavior.autoAnswer.help") : ai("behavior.autoAnswer.disabledReason")} />
      </div>
      {(["gigaamSilenceMs", "autoAnswerDelayMs"] as const).map((key) => {
        const { min, max, step } = ASSIST_TIMING[key];
        const label = t(`assist.timing.${key}`);
        const value = t("assist.timing.value", { ms: defaults[key] });
        return (
          <div key={key} className="flex min-w-0 flex-col gap-0.5 max-[409px]:col-span-2 max-[409px]:flex-row max-[409px]:items-center max-[409px]:gap-2">
            <div className="ui-meta flex items-center gap-1 max-[409px]:w-[10.25rem]">
              <TruncatedText text={label} className="min-w-0" />
              <HelpTip label={label} body={t(`assist.timing.${key}Help`)} />
              <span className="ml-auto shrink-0 font-medium tabular-nums text-primary">{value}</span>
            </div>
            <input type="range" aria-label={label} aria-valuetext={value} min={min} max={max} step={step}
              value={defaults[key]} onChange={(e) => update({ [key]: e.currentTarget.valueAsNumber })}
              className="ui-focus h-4 w-full min-w-0 cursor-pointer accent-primary max-[409px]:flex-1" />
          </div>
        );
      })}
    </div>
  );
}

export function AssistSourcePicker({ meetingId }: { meetingId: string }) {
  const t = useT("images");
  const source = useMeetingStore((s) => s.assistSource);
  const tier = useLiveImageTier();
  const choice = useMeetingStore((s) => s.assistModel);
  const refusal = useConfigStore((s) => imageRefusal(s, tier, choice?.provider === s.llmProvider ? choice.selected : undefined));
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // Display previews and the live selector share one native desktop slot. The
  // queue survives a close/reopen while the previous windows are being destroyed.
  const desktop = useRef(Promise.resolve());
  const close = useCallback(() => setOpen(false), []);
  const choose = useCallback(async (selection: AssistSource | null) => {
    const current = () => {
      const state = useMeetingStore.getState();
      return state.activeMeeting?.id === meetingId && state.assistSource === source;
    };
    if (!current()) return;
    setOpen(false);
    if (selection?.kind === "area" || source?.kind === "area") {
      setBusy(true);
      try {
        await setAssistOutline(meetingId, selection?.kind === "area" ? selection.area : null, t("assist.off"));
      } catch {
        if (current()) showToast(t("assist.outlineFailed"), "error");
        return;
      } finally {
        setBusy(false);
      }
    }
    if (current()) useMeetingStore.setState({ assistSource: selection });
  }, [meetingId, source, t]);
  const title = t("assist.menu");
  const Icon = source ? icons[source.kind] : ChevronDown;
  const label = source?.kind === "screen" ? t("assist.screenN", { n: source.number })
    : source ? t(`assist.${source.kind}`) + (source.kind === "application" ? " · " + source.windows.length : "") : "";
  const tip = source ? `${title} · ${label} · ${description(source)}` : title;

  return (
    <>
      <Tooltip content={<ActionTip name={tip} help={refusal ?? t("assist.hint")} />}>
        <button
          type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={tip}
          disabled={busy} onClick={() => setOpen(true)}
          className={cn(CHIP_BASE, "rounded-l-none border-l border-border/60 px-1.5 hover:bg-accent/50",
            source ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground")}
        >
          <Icon className="size-3" aria-hidden="true" />
          {source && <>{label}<ChevronDown className="size-3" aria-hidden="true" /></>}
        </button>
      </Tooltip>
      {open && (
        <Gallery source={source} refusal={refusal} close={close} choose={choose} desktop={desktop} />
      )}
    </>
  );
}

/** Only visible cards get a local preview. Unmounting drops the cache and stops the queue. */
function WindowTiles({ items, application, selected, toggle }: {
  items: AssistWindow[];
  application: boolean;
  selected: AssistWindow[];
  toggle: (item: AssistWindow, checked: boolean) => void;
}) {
  const t = useT("images");
  const grid = useRef<HTMLDivElement>(null);
  const [images, setImages] = useState<Record<string, AssistPreview>>({});
  const loaded = useRef(new Set<string>());
  useEffect(() => {
    if (!grid.current || typeof IntersectionObserver === "undefined") return;
    let gone = false;
    let busy = false;
    const visible = new Set<string>();
    const load = async () => {
      if (busy || gone) return;
      const ids = [...visible].filter((id) => !loaded.current.has(id)).slice(0, 4);
      if (!ids.length) return;
      busy = true;
      const batch = await previewAssistWindows(ids).catch(() => []);
      if (gone) return;
      ids.forEach((id) => loaded.current.add(id));
      setImages((prev) => ({ ...prev, ...Object.fromEntries(batch.map((p) => [p.id, p])) }));
      busy = false;
      void load();
    };
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = entry.target.getAttribute("data-window");
        if (id) entry.isIntersecting ? visible.add(id) : visible.delete(id);
      }
      void load();
    });
    for (const node of grid.current.children) observer.observe(node);
    return () => { gone = true; observer.disconnect(); };
  }, [items]);

  return (
    <div ref={grid} className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,8.125rem),1fr))] gap-2">
      {items.map((w) => {
        const checked = selected.some((s) => s.id === w.id);
        const full = !checked && application && selected.length >= MAX_IMAGES && selected[0]?.group === w.group;
        const image = images[w.id];
        return (
          <Tile key={w.id} windowId={w.id} label={w.title} icon={image?.icon} preview={image?.preview}
            disabled={w.minimized || full} checked={checked} onClick={() => toggle(w, checked)}
            fallback={w.minimized ? t("assist.minimized") : loaded.current.has(w.id) ? t("assist.noPreview") : t("assist.loading")} />
        );
      })}
    </div>
  );
}

function Tile({ windowId, label, detail, preview, icon, fallback, checked, disabled, onClick }: {
  windowId?: string;
  label: string;
  detail?: string;
  preview?: string | null;
  icon?: string | null;
  fallback: string;
  checked: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const Glyph = windowId ? AppWindow : Monitor;
  return (
    <Button variant="ghost" size="sm" data-window={windowId} aria-label={label} aria-pressed={checked}
      disabled={disabled} onClick={onClick}
      className={cn("group relative h-auto min-w-0 flex-col gap-1.5 rounded-lg border p-1.5 text-foreground",
        checked ? "border-primary bg-primary/10 hover:bg-primary/15" : "border-border/60 bg-muted/20 hover:border-primary/60")}>
      <span className={cn("flex w-full items-center justify-center overflow-hidden rounded bg-background/80",
        windowId ? "aspect-video [@media(max-height:300px)]:aspect-[2.5]"
          : "h-[clamp(5rem,37vh,12rem)] [@media(max-height:350px)]:h-[clamp(2.25rem,calc(100vh-248px),6rem)]")}>
        {preview ? <img alt="" draggable={false} src={preview} className="h-full w-full object-contain" /> : (
          <span className="ui-meta flex flex-col items-center gap-1 whitespace-normal text-muted-foreground">
            <Glyph size={20} strokeWidth={1.5} aria-hidden />{fallback}
          </span>
        )}
      </span>
      <span className="flex w-full min-w-0 items-center justify-center gap-1.5 px-0.5">
        {icon ? <img alt="" draggable={false} src={icon} className="size-3.5 shrink-0" />
          : <Glyph size={14} className="shrink-0 text-muted-foreground" aria-hidden />}
        <TruncatedText text={label} className={cn("ui-meta min-w-0", windowId && "flex-1 text-left")} />
      </span>
      {detail && <span className="text-meta tabular-nums text-muted-foreground [@media(max-height:300px)]:hidden">{detail}</span>}
      {checked && <span className="ui-solid absolute right-2 top-2 rounded-full p-0.5 shadow">
        <Check size={14} strokeWidth={3} aria-hidden />
      </span>}
    </Button>
  );
}

function AreaDiagram({ area }: { area?: AssistArea }) {
  const t = useT("images");
  const { monitor, crop } = area ?? {};
  const width = monitor ? monitor.right - monitor.left : 16;
  const height = monitor ? monitor.bottom - monitor.top : 9;
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-2 text-center [@media(max-height:350px)]:gap-1 [@media(max-height:350px)]:py-0">
      <div className="relative rounded-md border border-border bg-background/80 [@media(max-height:350px)]:hidden"
        style={{ width: `min(100%, 14rem, ${Math.min(3, width / height) * 22}vh)`, aspectRatio: width / height }}>
        <span className="absolute rounded-sm border-2 border-dashed border-primary bg-primary/15"
          style={crop ? {
            left: `${crop.left / width * 100}%`, top: `${crop.top / height * 100}%`,
            width: `${(crop.right - crop.left) / width * 100}%`, height: `${(crop.bottom - crop.top) / height * 100}%`,
          } : { inset: "18% 15% 25% 24%" }} />
      </div>
      {area && <span className="ui-meta font-medium tabular-nums">{description({ kind: "area", area })}</span>}
      <p className="ui-meta max-w-xs text-muted-foreground">{t("assist.areaHint")}</p>
    </div>
  );
}

function Gallery({ source, refusal, close, choose, desktop }: {
  source: AssistSource | null;
  refusal: string | null;
  close: () => void;
  choose: (source: AssistSource | null) => void;
  desktop: MutableRefObject<Promise<void>>;
}) {
  const t = useT("images");
  const title = t("assist.title");
  const id = useId();
  const [mode, setMode] = useState<Kind>(source?.kind ?? "window");
  // Opening settings must not launch a native picker over the timing controls.
  const [editingArea, setEditingArea] = useState(false);
  const [filter, setFilter] = useState("");
  const [search, setSearch] = useState(false);
  const [revision, setRevision] = useState(0);
  const [windows, setWindows] = useState<AssistWindow[]>([]);
  const [screens, setScreens] = useState<AssistScreen[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [draft, setDraft] = useState<AssistSource | null>(source);
  const activeTab = useRef<HTMLButtonElement>(null);
  const application = mode === "application";
  const windowMode = mode === "window" || application;
  const collection = windowMode ? "windows" : mode;
  const selected = draft?.kind !== mode ? [] : draft.kind === "window" ? [draft.window]
    : draft.kind === "application" ? draft.windows : [];
  const items = useMemo(() => {
    const query = filter.trim().toLowerCase();
    const matches = windows.filter((w) => `${w.app} ${w.title}`.toLowerCase().includes(query));
    return application ? matches.sort((a, b) => a.app.localeCompare(b.app) || a.group.localeCompare(b.group)) : matches;
  }, [windows, filter, application]);

  useLayoutEffect(() => {
    if (refusal || (collection === "area" && !editingArea)) return;
    let stale = false;
    let picking = false;
    setLoading(true);
    setError(false);
    // Start after mount so Strict Mode's discarded pass cannot open a picker.
    const load = async () => {
      if (stale) return;
      try {
        if (collection === "area") {
          picking = true;
          const area = await pickAssistArea(screenPickerHint());
          picking = false;
          if (stale) return;
          if (area) choose({ kind: "area", area });
          else close();
        } else if (collection === "screen") {
          const result = await listAssistScreens();
          if (!stale) setScreens(result);
        } else {
          const result = await listAssistWindows();
          if (!stale) setWindows(result);
        }
      } catch {
        picking = false;
        if (stale) return;
        if (collection === "area") {
          close();
          showToast(t("assist.pickFailed"), "error");
        } else setError(true);
      } finally {
        if (!stale) setLoading(false);
      }
    };
    // Hiding a Tauri window can leave React mounted between meetings.
    const onVisibility = () => { if (document.hidden) close(); };
    if (collection === "area") document.addEventListener("visibilitychange", onVisibility);
    if (collection === "windows") queueMicrotask(load);
    else desktop.current = desktop.current.then(load);
    return () => {
      stale = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (picking) void cancelScreenPicker({ assistOnly: true }).catch(() => {});
    };
  }, [collection, editingArea, revision, refusal, desktop, choose, close, t]);

  const toggle = (w: AssistWindow, checked: boolean) => {
    if (!application) return setDraft({ kind: "window", window: w });
    const next = checked ? selected.filter((s) => s.id !== w.id)
      : selected[0]?.group === w.group ? [...selected, w] : [w];
    setDraft(next.length ? { kind: "application", windows: next } : null);
  };
  const switchTab = (kind: Kind) => {
    setEditingArea(kind === "area");
    if (kind === mode) return;
    if (!windowMode || kind === "area" || kind === "screen") {
      setFilter("");
      setScreens([]);
      setSearch(false);
      setLoading(true);
    }
    setMode(kind);
    setDraft(source?.kind === kind ? source : null);
  };
  const screenIndex = draft?.kind === "screen" ? screens.findIndex(({ area }) =>
    area.display === draft.area.display && area.monitor.left === draft.area.monitor.left &&
    area.monitor.top === draft.area.monitor.top && area.monitor.right === draft.area.monitor.right &&
    area.monitor.bottom === draft.area.monitor.bottom) : -1;
  const valid = mode === "screen" ? screenIndex >= 0
    : selected.length > 0 && selected.every((s) => windows.some((w) => w.id === s.id && !w.minimized));
  const status = error ? t("assist.pickFailed") : loading ? t("assist.loading")
    : windowMode ? !items.length && t("assist.empty") : !screens.length && t("assist.pickFailed");

  const header = (
    <div className="-mt-2">
      <AssistTiming />
      <div className="mb-1.5 flex h-7 items-center gap-1">
        {search && windowMode ? (
          <>
            <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden />
            <input type="search" autoFocus aria-label={t("assist.search")} placeholder={t("assist.search")}
              className="ui-field ui-focus ui-meta h-7 min-w-0 flex-1 rounded-md border border-input px-2 outline-none"
              value={filter} onChange={(e) => setFilter(e.target.value)} />
            <IconButton aria-label={t("common:titleBar.close")} onClick={() => { setFilter(""); setSearch(false); }}>
              <X size={14} />
            </IconButton>
          </>
        ) : (
          <>
            <TruncatedText className="ui-body min-w-0 font-semibold" text={title} />
            <HelpTip label={title} body={application ? t("assist.limit", { max: MAX_IMAGES }) : t("assist.hint")} />
            <span className="flex-1" />
            {!refusal && windowMode && (
              <Tooltip content={t("assist.search")}>
                <IconButton aria-label={t("assist.search")} onClick={() => setSearch(true)}><Search size={15} /></IconButton>
              </Tooltip>
            )}
          </>
        )}
        {!refusal && mode !== "area" && (
          <Tooltip content={t("assist.refresh")}>
            <IconButton aria-label={t("assist.refresh")} disabled={loading}
              onClick={() => { setDraft(null); setRevision(revision + 1); }}>
              <RefreshCw size={14} className={loading ? "animate-spin" : undefined} />
            </IconButton>
          </Tooltip>
        )}
      </div>
      {!refusal && (
        <div className="-mb-2 flex border-b border-border" role="tablist" aria-label={title}>
          {tabs.map((kind, index) => {
            const active = kind === mode;
            const Glyph = icons[kind];
            const label = t(`assist.${kind}`);
            return (
              <Button key={kind} ref={active ? activeTab : undefined} size="sm" variant="ghost" role="tab"
                id={id + kind} aria-selected={active} aria-controls={id} aria-label={label} tabIndex={active ? 0 : -1}
                className={cn("ui-meta -mb-px h-8 min-w-0 flex-auto shrink gap-1 rounded-none border-b-2 px-1",
                  active ? "border-primary text-foreground" : "border-transparent")}
                onClick={() => switchTab(kind)}
                onKeyDown={(event) => {
                  if (active && editingArea && kind === "area" && event.key === "Enter") {
                    event.preventDefault();
                    if (!event.repeat) void pickWholeAssistArea().catch(() => showToast(t("assist.pickFailed"), "error"));
                    return;
                  }
                  const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
                    : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
                    : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
                  if (next < 0) return;
                  event.preventDefault();
                  document.getElementById(id + tabs[next])?.focus();
                  switchTab(tabs[next]);
                }}>
                <Glyph size={14} aria-hidden className="hidden shrink-0 min-[480px]:block" />
                <TruncatedText text={label} className="min-w-0" />
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );

  const footer = (
    <>
      {source && (
        <Button size="sm" variant="ghost" aria-label={t("assist.stopSharing")} className="ui-meta mr-auto px-1.5"
          onClick={() => choose(null)}>
          <CircleOff size={14} aria-hidden /><span className="hidden min-[470px]:inline">{t("assist.stopSharing")}</span>
        </Button>
      )}
      {!refusal && application && (
        <span className="ui-meta mr-auto flex min-w-0 items-center gap-1.5 tabular-nums text-muted-foreground">
          {selected[0] && <TruncatedText text={selected[0].app} className="hidden min-w-0 min-[470px]:block" />}
          <span className="shrink-0" role="status">{selected.length} / {MAX_IMAGES}</span>
        </span>
      )}
      <Button size="sm" variant="quiet" className="ui-meta" onClick={close}>
        {editingArea || search || draft !== source ? t("common:cancel") : t("common:titleBar.close")}
      </Button>
      {!refusal && mode === "area" && !editingArea && (
        <Button size="sm" variant="primary" className="ui-meta" onClick={() => switchTab("area")}>
          {t("assist.changeArea")}
        </Button>
      )}
      {!refusal && mode !== "area" && (
        <Button size="sm" variant="primary" className="ui-meta disabled:opacity-50"
          disabled={loading || error || !valid} onClick={() => choose(draft)}>
          {t("assist.apply")}
        </Button>
      )}
    </>
  );

  return (
    <div className="contents" onKeyDown={(event) => event.stopPropagation()}>
      <Dialog open onClose={close} size="lg" title={t("assist.menu")} initialFocusRef={activeTab} header={header} footer={footer}>
        {refusal ? <p className="ui-body text-muted-foreground">{refusal}</p> : (
          <div role="tabpanel" id={id} aria-labelledby={id + mode} className="max-h-[19rem] [@media(max-height:350px)]:-my-1">
            {mode === "area" ? <AreaDiagram area={source?.kind === "area" ? source.area : undefined} />
              : status ? <p className="ui-meta py-10 text-center text-muted-foreground" role="status">{status}</p>
              : windowMode ? (
                <WindowTiles items={items} application={application} selected={selected} toggle={toggle} />
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {screens.map(({ area, preview }, i) => (
                    <Tile key={area.display} label={t("assist.screenN", { n: i + 1 })} preview={preview}
                      detail={`${area.crop.right} × ${area.crop.bottom}`} fallback={t("assist.noPreview")}
                      checked={i === screenIndex} onClick={() => setDraft({ kind: "screen", area, number: i + 1 })} />
                  ))}
                </div>
              )}
          </div>
        )}
      </Dialog>
    </div>
  );
}
