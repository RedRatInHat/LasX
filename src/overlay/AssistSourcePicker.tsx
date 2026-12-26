import { useEffect, useRef, useState } from "react";
import { AppWindow, Check, ChevronDown, ChevronLeft, ChevronRight, CircleOff, Layers, RefreshCw, Scan, Search, Square, SquareCheck } from "lucide-react";
import { useT } from "../i18n";
import { imageRefusal, MAX_IMAGES } from "../lib/imageAttachments";
import { listAssistWindows, pickAssistArea } from "../lib/ipc";
import { screenPickerHint } from "../lib/screenCapture";
import type { AssistSource, AssistWindow } from "../lib/types";
import { cn } from "../lib/utils";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { showToast } from "../stores/toastStore";
import { Button, HelpTip, IconButton, Popover, Tooltip, TruncatedText } from "../ui";
import { ActionTip } from "./ActionTip";
import { CHIP_BASE } from "./chipStyles";

const icons = { window: AppWindow, application: Layers, area: Scan };
const row = "ui-meta h-7 w-full justify-start gap-2 px-2 text-left font-normal text-foreground/90";
type WindowMode = "window" | "application";

function description(source: AssistSource) {
  if (source.kind === "window") return source.window.app + " · " + source.window.title;
  if (source.kind === "application") return source.windows[0].app + " · " + source.windows.map((w) => w.title).join(", ");
  const { monitor, crop } = source.area;
  return `${crop.right - crop.left} × ${crop.bottom - crop.top} px · (${monitor.left + crop.left}, ${monitor.top + crop.top})`;
}

/** The arrow beside Assist changes future manual requests. It never submits a request. */
export function AssistSourcePicker({ meetingId }: { meetingId: string }) {
  const t = useT("images");
  const source = useMeetingStore((s) => s.assistSource);
  const refusal = useConfigStore(imageRefusal);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<WindowMode | null>(null);
  const [picking, setPicking] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); setMode(null); };
  const current = () => {
    const state = useMeetingStore.getState();
    return state.activeMeeting?.id === meetingId && state.assistSource === source;
  };
  const choose = (selection: AssistSource | null) => {
    if (current()) useMeetingStore.setState({ assistSource: selection });
    close();
  };
  const pickArea = async () => {
    close();
    setPicking(true);
    try {
      const area = await pickAssistArea(screenPickerHint());
      if (area) choose({ kind: "area", area });
    } catch {
      if (current()) showToast(t("assist.pickFailed"), "error");
    } finally {
      setPicking(false);
    }
  };
  const title = t("assist.title");
  const Icon = source ? icons[source.kind] : ChevronDown;
  const label = source ? t(`assist.${source.kind}`) + (source.kind === "application" ? " · " + source.windows.length : "") : "";
  const tip = source ? `${title} · ${label} · ${description(source)}` : title;
  const list = refusal ? null : mode;

  return (
    <>
      <Tooltip content={<ActionTip name={tip} help={refusal ?? t("assist.hint")} />}>
        <button
          type="button" ref={anchor} aria-haspopup="dialog" aria-expanded={open} aria-label={tip}
          disabled={picking} onClick={() => open ? close() : setOpen(true)}
          className={cn(CHIP_BASE, "rounded-l-none border-l border-border/60 px-1.5 hover:bg-accent/50",
            source ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground")}
        >
          <Icon className="size-3" aria-hidden="true" />
          {source && <>{label}<ChevronDown className="size-3" aria-hidden="true" /></>}
        </button>
      </Tooltip>
      <Popover
        key={list ?? "sources"}
        anchorRef={anchor} align="end" open={open} onClose={close}
        label={list ? t(`assist.${list}`) : title}
        className={cn("flex flex-col p-1.5", list ? "w-64" : "w-52")}
      >
        <div className="flex min-h-0 flex-col" onKeyDown={(e) => e.stopPropagation()}>
          {list ? (
            <WindowList mode={list} source={source} choose={choose} back={() => setMode(null)} />
          ) : (
            <>
              <div className="flex items-center justify-between gap-1 pl-2">
                <TruncatedText className="ui-meta min-w-0 font-semibold text-muted-foreground" text={title} />
                <HelpTip label={title} body={t("assist.hint")} />
              </div>
              {refusal && <p className="ui-meta px-2 py-1 text-muted-foreground">{refusal}</p>}
              {(["window", "application", "area"] as const).map((kind) => {
                const Glyph = icons[kind];
                const active = source?.kind === kind;
                return (
                  <Button key={kind} size="sm" variant="ghost" disabled={!!refusal}
                    aria-label={t(`assist.${kind}`)} aria-pressed={active}
                    className={cn(row, active && "h-auto bg-accent/60 py-1")}
                    onClick={() => kind === "area" ? void pickArea() : setMode(kind)}>
                    <Glyph size={14} className={active ? "text-primary" : "text-muted-foreground"} aria-hidden />
                    <span className="min-w-0 flex-1">
                      {t(`assist.${kind}`)}
                      {active && <TruncatedText text={description(source)} className="block text-meta text-muted-foreground" />}
                    </span>
                    {active ? <Check size={13} className="text-primary" aria-hidden />
                      : kind !== "area" && <ChevronRight size={13} className="text-muted-foreground/60" aria-hidden />}
                  </Button>
                );
              })}
              {source && (
                <div className="mt-1 border-t border-border/40 pt-1">
                  <Button size="sm" variant="ghost" className={cn(row, "text-muted-foreground")} onClick={() => choose(null)}>
                    <CircleOff size={14} aria-hidden />{t("assist.off")}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </Popover>
    </>
  );
}

/** Group by executable, then confirm the exact windows. A newly opened window is never opted in. */
function WindowList({ mode, source, choose, back }: {
  mode: WindowMode;
  source: AssistSource | null;
  choose: (source: AssistSource) => void;
  back: () => void;
}) {
  const t = useT("images");
  const [items, setItems] = useState<AssistWindow[] | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState("");
  const [selection, setSelection] = useState<AssistWindow[]>([]);
  useEffect(() => {
    let stale = false;
    setItems(null);
    setError(false);
    setSelection([]);
    listAssistWindows().then((windows) => {
      if (stale) return;
      setItems(windows);
      if (mode === "application" && source?.kind === mode) {
        setSelection(windows.filter((w) => !w.minimized && source.windows.some((s) => s.id === w.id)));
      }
    }).catch(() => { if (!stale) setError(true); });
    return () => { stale = true; };
  }, [mode, source, revision]);

  const groups = new Map<string, AssistWindow[]>();
  const query = filter.trim().toLowerCase();
  for (const w of items ?? []) {
    if (!`${w.app} ${w.title}`.toLowerCase().includes(query)) continue;
    const group = groups.get(w.group) ?? [];
    group.push(w);
    groups.set(w.group, group);
  }
  const application = mode === "application";
  const toggle = (w: AssistWindow, checked: boolean) => {
    if (!application) return choose({ kind: "window", window: w });
    if (checked) setSelection(selection.filter((s) => s.id !== w.id));
    else setSelection(selection[0]?.group === w.group ? [...selection, w] : [w]);
  };
  const title = t(`assist.${mode}`);
  return (
    <>
      <div className="flex shrink-0 items-center gap-1">
        <IconButton aria-label={t("assist.back")} onClick={back}><ChevronLeft size={15} /></IconButton>
        <span className="ui-meta font-semibold">{title}</span>
        {application && <HelpTip label={title} body={t("assist.limit", { max: MAX_IMAGES })} />}
        <Tooltip content={t("assist.refresh")}>
          <IconButton className="ml-auto" aria-label={t("assist.refresh")} onClick={() => setRevision(revision + 1)}>
            <RefreshCw size={13} />
          </IconButton>
        </Tooltip>
      </div>
      <div className="relative mx-1 my-1 shrink-0">
        <Search size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <input autoFocus type="search" aria-label={t("assist.search")} placeholder={t("assist.search")}
          className="ui-field ui-focus ui-meta h-7 w-full rounded-md border border-input pl-7 pr-2 outline-none"
          value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="min-h-0 max-h-40 scroll-pt-5 overflow-y-auto overscroll-contain">
        {groups.size === 0 && (
          <p role="status" className="ui-meta p-2 text-muted-foreground">{error ? t("assist.pickFailed") : items ? t("assist.empty") : t("assist.loading")}</p>
        )}
        {[...groups].map(([group, windows]) => (
          <div key={group} role="group" aria-label={windows[0].app}>
            <TruncatedText text={windows[0].app} className="sticky top-0 z-10 block h-5 bg-popover px-2 pt-0.5 text-meta font-semibold text-muted-foreground" />
            {windows.map((w) => {
              const checked = application ? selection.some((s) => s.id === w.id) : source?.kind === "window" && source.window.id === w.id;
              const full = !checked && selection.length >= MAX_IMAGES && selection[0]?.group === w.group;
              const Mark = checked ? SquareCheck : Square;
              return (
                <Button size="sm" variant="ghost" key={w.id} className={cn(row, "flex h-6", checked && "bg-accent/60")}
                  disabled={w.minimized || full} aria-pressed={checked} onClick={() => toggle(w, checked)}>
                  {application && <Mark size={14} className={checked ? "text-primary" : "text-muted-foreground/60"} aria-hidden />}
                  <TruncatedText text={w.title} className="min-w-0 flex-1" />
                  {!application && checked && <Check size={13} className="text-primary" aria-hidden />}
                  {w.minimized && <span className="text-meta text-muted-foreground">{t("assist.minimized")}</span>}
                </Button>
              );
            })}
          </div>
        ))}
      </div>
      {application && (
        <div className="mt-1 flex shrink-0 items-center gap-2 border-t border-border/40 pl-2 pt-1">
          <span className="ui-meta tabular-nums text-muted-foreground" role="status">{selection.length} / {MAX_IMAGES}</span>
          <Button className="ui-meta ml-auto" size="sm" variant="quiet" disabled={!selection.length}
            onClick={() => choose({ kind: "application", windows: selection })}>
            <Check size={13} aria-hidden />{t("assist.apply")}
          </Button>
        </div>
      )}
    </>
  );
}
