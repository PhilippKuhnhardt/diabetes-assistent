// "+" (concept 2026-11-18): a short choice of what to enter, four tiles in a grid; each tile already says what it would do (the correction dose now, whether
// basal is still open today). Choosing hands over to app.tsx, which opens the entry in that mode.

import { t } from "./i18n.ts";
import css from "./quick-add.module.css";

// Four tiles: the agent, one full manual entry for carbs and insulin (also a
// correction alone), sport and basal.
export type QuickAddKind = "meal" | "manual" | "exercise" | "basal";

const CHOICES: { key: QuickAddKind; title: string; main?: boolean }[] = [
  { key: "meal", title: `✦ ${t("quick.meal")}`, main: true },
  { key: "manual", title: t("quick.manual") },
  { key: "exercise", title: t("quick.exercise") },
  { key: "basal", title: t("quick.basal") },
];

export function QuickAdd({
  hints,
  onChoose,
  onClose,
}: {
  hints: Partial<Record<QuickAddKind, string>>;
  onChoose: (kind: QuickAddKind) => void;
  onClose: () => void;
}) {
  return (
    <div class={css.quickAdd}>
      <div class={css.quickAddHead}>
        <span class={css.grab} aria-hidden="true" />
        <h2>{t("quick.title")}</h2>
        <button type="button" class="quiet" aria-label={t("common.close")} onClick={onClose}>
          ×
        </button>
      </div>
      <div class={css.choices}>
        {CHOICES.map(choice => (
          <button
            key={choice.key}
            type="button"
            class={`${css.choice}${choice.main ? ` ${css.main}` : ""}`}
            data-choice={choice.key}
            onClick={() => onChoose(choice.key)}
          >
            <b>{choice.title}</b>
            <small>{hints[choice.key] || ""}</small>
          </button>
        ))}
      </div>
    </div>
  );
}
