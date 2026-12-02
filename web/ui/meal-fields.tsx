// The fields a meal has wherever it is entered or changed: the entry form (web/ui/entry.tsx), a saved
// meal's card (web/ui/entry-card.tsx) and the meal chat (web/ui/agent-chat.tsx). KH-Sicherheit, the
// Fettreich/Schnell chips and the fat/protein surcharge choice are built once here, so creating and
// editing a meal cannot drift apart again. What they offer comes from the server;
// the dose recommendation stays in the entry form on purpose.

import type { ComponentChildren } from "preact";
import type { Certainty, Num } from "../types.ts";
import { t } from "./i18n.ts";
import { gl, glNum, num } from "./lib.tsx";
import css from "./meal-fields.module.css";

// KH-Sicherheit is a three-stop slider (unsure, roughly known, weighed) that starts in the middle.
export const CERTAINTY_LEVELS: Certainty[] = ["unsure", "known", "weighed"];
const CERTAINTY_SLIDER_LABELS = [
  t("certainty.slider.unsure"),
  t("certainty.slider.known"),
  t("certainty.slider.weighed"),
];

// onChange follows the slider; onCommit (optional) runs once it is let go.
export function CertaintySlider({
  level,
  onChange,
  onCommit,
}: {
  level: number;
  onChange: (level: number) => void;
  onCommit?: () => void;
}) {
  return (
    <span class={css.certaintySlider} data-level={CERTAINTY_LEVELS[level]}>
      <input
        type="range"
        name="certainty_level"
        min="0"
        max="2"
        step="1"
        value={level}
        aria-label={t("certainty.sliderLabel")}
        onInput={event => onChange(Number(event.currentTarget.value))}
        onChange={() => onCommit?.()}
      />
      <output class={css.certaintyLabel}>{CERTAINTY_SLIDER_LABELS[level]}</output>
    </span>
  );
}

const FactorChip = ({
  name,
  label,
  title,
  checked,
  onChange,
}: {
  name: string;
  label: string;
  title: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) => (
  <label class={`chip chip-toggle ${css.factorChip}`} title={title}>
    <input
      type="checkbox"
      name={name}
      aria-label={label}
      checked={checked}
      onChange={event => onChange(event.currentTarget.checked)}
    />
    <span class={`factor-icon factor-${name}`} aria-hidden="true" />
    <span>{label}</span>
  </label>
);

// Schnell; the caller places it (inside its own chip row). The Fettreich chip was replaced by the fat/protein
// level (FatLevel) and the agent's estimate (2026-11-26); old fat marks are still read and kept.
export const FactorChips = ({ fast, onFast }: { fast: boolean; onFast: (fast: boolean) => void }) => (
  <FactorChip name="fast" label={t("factor.fast")} title={t("factor.fastTitle")} checked={fast} onChange={onFast} />
);

// A segmented switch: one of a few options, the chosen one pressed. `data` names a data attribute
// (data-<data>=key) on each button for tests and styles.
export function Segments<K extends string>({
  value,
  options,
  onChange,
  label,
  data,
  disabled,
}: {
  value: K | null | undefined;
  options: readonly (readonly [K, ComponentChildren])[];
  onChange: (key: K) => void;
  label: string;
  data?: string;
  disabled?: boolean;
}) {
  return (
    <div class={css.segments} role="group" aria-label={label}>
      {options.map(([key, text]) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          disabled={disabled}
          {...(data ? { [`data-${data}`]: key } : {})}
          onClick={() => onChange(key)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

// Fat and protein of an entry without the agent's estimate: Nichts / Normal / Fett, which the server turns
// into FPE (app/fpe.py LEVELS).
export type FatLevelKey = "none" | "normal" | "fat";
const FAT_LEVELS: FatLevelKey[] = ["none", "normal", "fat"];

export const FatLevel = ({
  value,
  onChange,
}: {
  value: FatLevelKey | null | undefined;
  onChange: (level: FatLevelKey) => void;
}) => (
  <div class="card-group meal-fat-level">
    <div class="card-group-head">
      <b>{t("surcharge.levelTitle")}</b>
    </div>
    <Segments
      label={t("surcharge.levelTitle")}
      value={value}
      data="fpe-level"
      onChange={onChange}
      options={FAT_LEVELS.map(key => [key, t(`surcharge.levels.${key}`)] as const)}
    />
  </div>
);

// Static or calculated fat/protein surcharge (app/fpe.py). `calculated` is fpe.view from the server
// ({fpe, mgdl, minutes, fat_g, protein_g}); `staticMgdl` the static surcharge with the fat mark as set.
// The entry form adds that a split then gives the carbs now and the surcharge later.
export type SurchargeMode = "static" | "fpe";
/** The calculated fat/protein surcharge as the server shows it (fpe.view). */
export interface SurchargeView {
  fpe: Num;
  mgdl: Num;
  minutes: number;
  fat_g: Num | null;
  protein_g: Num | null;
}

export function SurchargeChoice({
  mode,
  calculated,
  staticMgdl,
  fat,
  splitNote,
  onChange,
}: {
  mode: SurchargeMode | null | undefined;
  calculated: SurchargeView;
  staticMgdl?: Num | null;
  fat?: boolean;
  splitNote?: boolean;
  onChange: (mode: SurchargeMode) => void;
}) {
  return (
    <div class={`card-group ${css.mealSurcharge}`}>
      <div class="card-group-head">
        <b>{t("surcharge.title")}</b>
        <small>
          {t("surcharge.detail", {
            fat: num(calculated.fat_g, 0),
            protein: num(calculated.protein_g, 0),
            fpe: num(calculated.fpe, 1),
            hours: num(calculated.minutes / 60, 1),
          })}
        </small>
      </div>
      <Segments
        label={t("surcharge.label")}
        value={mode}
        data="surcharge-mode"
        onChange={onChange}
        options={[
          [
            "static",
            t("surcharge.static") +
              (staticMgdl != null ? ` ${gl(staticMgdl, 0)}` : "") +
              (fat ? ` ${t("surcharge.fatRich")}` : ""),
          ],
          ["fpe", t("surcharge.calculated", { mgdl: glNum(calculated.mgdl, 0) })],
        ]}
      />
      {splitNote && mode === "fpe" && <small class="hint">{t("surcharge.splitNote")}</small>}
    </div>
  );
}
