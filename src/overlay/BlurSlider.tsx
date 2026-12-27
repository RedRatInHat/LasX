import { useT } from "../i18n";
import { useConfigStore } from "../stores/configStore";
import { blurPercent } from "./backing";

export function BlurSlider({ id, focus }: { id?: string; focus?: boolean }) {
  const t = useT("settings");
  const level = useConfigStore((s) => s.overlayBlur);
  const set = useConfigStore((s) => s.setOverlayBlur);
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        autoFocus={focus}
        type="range"
        min={0}
        max={100}
        step={0.1}
        value={Math.round(level * 1000) / 10}
        aria-label={t("blur.label")}
        aria-valuetext={blurPercent(level)}
        onChange={(e) => set(Math.round(e.currentTarget.valueAsNumber * 10) / 1000)}
        className="ui-focus h-5 w-full min-w-0 cursor-pointer accent-primary"
      />
      <span className="w-12 shrink-0 text-right text-xs tabular-nums">{blurPercent(level)}</span>
    </div>
  );
}
