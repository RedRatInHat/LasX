import { useRef, useState } from "react";
import { AlignCenter, AlignLeft, AlignRight, CaseSensitive, Minus, Plus } from "lucide-react";
import { ColorPalette } from "../components/ColorPickerButton";
import { useT } from "../i18n";
import { useConfigStore } from "../stores/configStore";
import { Popover, Tooltip } from "../ui";
import { readingTextColor } from "../lib/themeText";

const ALIGN_KEYS = {
  left: "aiResponse.typeset.alignLeft",
  center: "aiResponse.typeset.alignCenter",
  right: "aiResponse.typeset.alignRight",
} as const;

const action =
  "ui-focus inline-flex h-7 min-w-7 items-center justify-center rounded-md hover:bg-accent disabled:opacity-40";
const alignment = { left: AlignLeft, center: AlignCenter, right: AlignRight };

type RowProps = {
  label: string;
  less: string;
  more: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  change: (value: number) => void;
  color?: { label: string; value: string; change: (value: string) => void };
};

function TextRow({ label, less, more, value, min, max, step = 1, change, color }: RowProps) {
  const [palette, setPalette] = useState(false);
  const adjust = (delta: number) => change(Math.min(max, Math.max(min, Number((value + delta).toFixed(1)))));
  return (
    <>
      <div className="flex items-center gap-1">
        <span className="mr-auto text-xs text-muted-foreground">{label}</span>
        <Tooltip content={less}>
          <button
            type="button"
            className={action}
            aria-label={less}
            disabled={value <= min}
            onClick={() => adjust(-step)}
          >
            <Minus size={13} />
          </button>
        </Tooltip>
        <span className="w-7 text-center text-xs tabular-nums">{step < 1 ? value.toFixed(1) : value}</span>
        <Tooltip content={more}>
          <button
            type="button"
            className={action}
            aria-label={more}
            disabled={value >= max}
            onClick={() => adjust(step)}
          >
            <Plus size={13} />
          </button>
        </Tooltip>
        {color && (
          <Tooltip content={color.label}>
            <button
              type="button"
              className={action}
              aria-label={color.label}
              aria-expanded={palette}
              onClick={() => setPalette(!palette)}
            >
              <span
                className="h-4 w-4 rounded border border-border"
                style={{ backgroundColor: readingTextColor(color.value) }}
              />
            </button>
          </Tooltip>
        )}
      </div>
      {palette && color && (
        <div className="rounded-lg bg-[#111122] p-2">
          <ColorPalette
            value={color.value}
            onChange={(v) => {
              color.change(v);
              setPalette(false);
            }}
          />
        </div>
      )}
    </>
  );
}

function Typography({ transcript }: { transcript: boolean }) {
  const t = useT("overlay");
  const s = useConfigStore();
  return transcript ? (
    <>
      <TextRow
        label={t("transcriptPanel.text")}
        less={t("transcriptPanel.smallerText")}
        more={t("transcriptPanel.largerText")}
        value={s.transcriptFontSize}
        min={10}
        max={20}
        change={s.setTranscriptFontSize}
        color={{
          label: t("transcriptPanel.textColor"),
          value: s.transcriptTextColor,
          change: s.setTranscriptTextColor,
        }}
      />
      <TextRow
        label={t("transcriptPanel.translation")}
        less={t("transcriptPanel.smallerTranslation")}
        more={t("transcriptPanel.largerTranslation")}
        value={s.translationFontSize}
        min={9}
        max={18}
        change={s.setTranslationFontSize}
        color={{
          label: t("transcriptPanel.translationColor"),
          value: s.translationTextColor,
          change: s.setTranslationTextColor,
        }}
      />
    </>
  ) : (
    <>
      <TextRow
        label={t("aiResponse.typeset.title")}
        less={t("aiResponse.typeset.smaller")}
        more={t("aiResponse.typeset.larger")}
        value={s.aiResponseFontSize}
        min={8}
        max={32}
        change={s.setAiResponseFontSize}
        color={{
          label: t("aiResponse.typeset.color"),
          value: s.aiResponseTextColor,
          change: s.setAiResponseTextColor,
        }}
      />
      <TextRow
        label={t("aiResponse.typeset.lineHeightShort")}
        less={t("aiResponse.typeset.lineHeightLess")}
        more={t("aiResponse.typeset.lineHeightMore")}
        value={s.aiResponseLineHeight}
        min={1}
        max={3}
        step={0.1}
        change={s.setAiResponseLineHeight}
      />
      <TextRow
        label="↔"
        less={t("aiResponse.typeset.marginLess")}
        more={t("aiResponse.typeset.marginMore")}
        value={s.aiResponseHPad}
        min={0}
        max={80}
        step={4}
        change={s.setAiResponseHPad}
      />
      <div className="flex justify-end gap-1 border-t border-border/50 pt-1">
        {(["left", "center", "right"] as const).map((key) => {
          const Icon = alignment[key];
          const name = t(ALIGN_KEYS[key]);
          return (
            <Tooltip content={name} key={key}>
              <button
                type="button"
                className={action + " aria-pressed:bg-primary/15 aria-pressed:text-primary"}
                aria-label={name}
                aria-pressed={s.aiResponseAlign === key}
                onClick={() => s.setAiResponseAlign(key)}
              >
                <Icon size={15} />
              </button>
            </Tooltip>
          );
        })}
      </div>
    </>
  );
}

export function TextSettingsMenu({ panel }: { panel: "transcript" | "assistant" }) {
  const t = useT("overlay");
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const label = t("textSettings", { panel: t(panel === "transcript" ? "panels.transcript" : "panels.assistant") });
  return (
    <>
      <Tooltip content={label}>
        <button
          ref={anchor}
          type="button"
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          className="ui-focus h-6 shrink-0 rounded-md px-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent"
          onClick={() => setOpen(!open)}
        >
          <CaseSensitive size={16} aria-hidden="true" />
        </button>
      </Tooltip>
      <Popover
        label={label}
        anchorRef={anchor}
        open={open}
        onClose={() => setOpen(false)}
        align="end"
        className="w-60 space-y-1 p-2.5"
      >
        <Typography transcript={panel === "transcript"} />
      </Popover>
    </>
  );
}
