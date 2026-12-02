// "Darstellung": light, dark or the device's setting (2026-11-26). The choice lives per device in
// localStorage; web/public/theme.js applies it before the first paint, this panel changes it live.
import { useState } from "preact/hooks";
import { t } from "./i18n.ts";
import css from "./theme.module.css";

export type Theme = "system" | "light" | "dark";

const CHOICES: [Theme, string][] = [
  ["system", t("theme.system")],
  ["light", t("theme.light")],
  ["dark", t("theme.dark")],
];

export function storedTheme(): Theme {
  try {
    const stored = localStorage.getItem("theme");
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(choice: Theme): void {
  try {
    if (choice === "system") localStorage.removeItem("theme");
    else localStorage.setItem("theme", choice);
  } catch {
    /* storage blocked: the choice holds until the page reloads */
  }
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}

export function ThemePanel({ page }: { page: string | null }) {
  const [choice, setChoice] = useState(storedTheme);
  const pick = (value: Theme) => {
    applyTheme(value);
    setChoice(value);
  };
  return (
    <section class={`panel theme-panel${page === "theme" ? " is-current" : ""}`} data-settings-page="theme">
      <h2>{t("settings.pages.theme")}</h2>
      <div class={`entry-switch ${css.themeSwitch}`} role="group" aria-label={t("settings.pages.theme")}>
        {CHOICES.map(([value, label]) => (
          <button
            key={value}
            type="button"
            class="entry-mode"
            aria-pressed={choice === value}
            onClick={() => pick(value)}
          >
            {label}
          </button>
        ))}
      </div>
      <p class="hint">{t("theme.hint")}</p>
    </section>
  );
}
