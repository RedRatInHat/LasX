import { useEffect, useRef, useState } from "react";
import { AppWindow, ArrowLeft, Check, ChevronDown, Layers, RefreshCw, Scan, X } from "lucide-react";
import { useT } from "../i18n";
import { imageRefusal, MAX_IMAGES } from "../lib/imageAttachments";
import { listAssistWindows, pickAssistArea } from "../lib/ipc";
import { screenPickerHint } from "../lib/screenCapture";
import type { AssistSource, AssistWindow } from "../lib/types";
import { useConfigStore } from "../stores/configStore";
import { useMeetingStore } from "../stores/meetingStore";
import { showToast } from "../stores/toastStore";
import { Button, IconButton } from "../ui/Button";
import { Popover } from "../ui/Popover";
import { Tooltip } from "../ui/Tooltip";
import { TruncatedText } from "../ui/TruncatedText";

const icons = { window: AppWindow, application: Layers, area: Scan };
const row = "ui-focus flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent disabled:opacity-50";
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

  return (
    <>
      <Tooltip content={tip}>
        <button
          type="button" ref={anchor} aria-haspopup="dialog" aria-expanded={open} aria-label={tip}
          disabled={picking} onClick={() => open ? close() : setOpen(true)}
          className={`ui-focus flex items-center gap-1 rounded-r-lg border-l border-border/60 px-1.5 py-1 text-meta hover:bg-accent
            ${source ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground"}`}
        >
          <Icon className="size-3.5" aria-hidden="true" />
          {source && <>{label}<ChevronDown className="size-3" aria-hidden="true" /></>}
        </button>
      </Tooltip>
      <Popover anchorRef={anchor} align="end" open={open} onClose={close} label={title} className="w-[310px] p-2 text-meta">
        <div onKeyDown={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-1 px-1 pb-1">
            {mode && <IconButton aria-label={t("assist.back")} onClick={() => setMode(null)}><ArrowLeft size={14} /></IconButton>}
            <span className="font-semibold">{mode ? t(`assist.${mode}`) : title}</span>
          </div>
          {mode && !refusal ? (
            <WindowList mode={mode} source={source} choose={choose} />
          ) : (
            <>
              <p className="px-1 pb-2 leading-snug text-muted-foreground">{refusal ?? t("assist.hint")}</p>
              {source && (
                <div className="mb-1 rounded-lg bg-primary/10 p-1.5">
                  <div className="flex items-center gap-1">
                    <Icon size={14} aria-hidden="true" />
                    <span className="flex-1 font-medium">{label}</span>
                    <Button size="sm" variant="ghost" onClick={() => choose(null)}><X size={13} />{t("assist.off")}</Button>
                  </div>
                  <TruncatedText className="block" text={description(source)} lines={2} />
                </div>
              )}
              {(["window", "application", "area"] as const).map((kind) => {
                const Glyph = icons[kind];
                return (
                  <button type="button" key={kind} disabled={!!refusal} className={row}
                    onClick={() => kind === "area" ? void pickArea() : setMode(kind)}>
                    <Glyph size={15} aria-hidden="true" />
                    <span className="flex-1">{t(`assist.${kind}`)}</span>
                    {source?.kind === kind && <Check size={14} className="text-primary" aria-hidden="true" />}
                  </button>
                );
              })}
            </>
          )}
        </div>
      </Popover>
    </>
  );
}

/** Group by executable, then confirm the exact windows. A newly opened window is never opted in. */
function WindowList({ mode, source, choose }: {
  mode: WindowMode;
  source: AssistSource | null;
  choose: (source: AssistSource) => void;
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
  return (
    <>
      <div className="mb-1 flex gap-1">
        <input type="search" aria-label={t("assist.search")} placeholder={t("assist.search")}
          className="ui-focus min-w-0 flex-1 rounded-md border border-border/50 bg-background/50 px-2"
          value={filter} onChange={(e) => setFilter(e.target.value)} />
        <IconButton aria-label={t("assist.refresh")} onClick={() => setRevision(revision + 1)}><RefreshCw size={13} /></IconButton>
      </div>
      {application && <p className="p-1 text-muted-foreground">{t("assist.limit", { max: MAX_IMAGES })}</p>}
      <div className="max-h-[185px] overflow-y-auto overscroll-contain">
        {groups.size === 0 && (
          <p role="status" className="p-2">{error ? t("assist.pickFailed") : items ? t("assist.empty") : t("assist.loading")}</p>
        )}
        {[...groups].map(([group, windows]) => (
          <div key={group} role="group" aria-label={windows[0].app} className="mt-1">
            <TruncatedText text={windows[0].app} className="block px-2 font-semibold text-muted-foreground" />
            {windows.map((w) => {
              const checked = application ? selection.some((s) => s.id === w.id) : source?.kind === "window" && source.window.id === w.id;
              const full = !checked && selection.length >= MAX_IMAGES && selection[0]?.group === w.group;
              return (
                <button type="button" key={w.id} className={row} disabled={w.minimized || full}
                  aria-pressed={checked} onClick={() => toggle(w, checked)}>
                  {(application || checked) && (
                    <span className={`flex size-3.5 shrink-0 items-center justify-center rounded border ${checked ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/60"}`}>
                      {checked && <Check size={12} aria-hidden="true" />}
                    </span>
                  )}
                  <TruncatedText text={w.title} className="min-w-0 flex-1" />
                  {w.minimized && <span className="text-muted-foreground">{t("assist.minimized")}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {application && (
        <Button className="mt-2 w-full" variant="primary" size="sm" disabled={!selection.length}
          onClick={() => choose({ kind: "application", windows: selection })}>
          {t("assist.apply")} · {selection.length}/{MAX_IMAGES}
        </Button>
      )}
    </>
  );
}
