// The current glucose as a small badge for full-screen views that cover the top bar (meal chat):
// a dose decision always needs the value in sight (user feedback 2026-11-18). app.tsx publishes each
// refresh as window.currentGlucose and a "glucose:update" event.
import { useEffect, useState } from "preact/hooks";
import type { PublishedGlucose } from "../types.ts";
import css from "./glucose.module.css";
import { t } from "./i18n.ts";

export function GlucoseBadge() {
  const [glucose, setGlucose] = useState<PublishedGlucose | null>(window.currentGlucose || null);
  useEffect(() => {
    const update = (event: Event) => setGlucose((event as CustomEvent<PublishedGlucose>).detail);
    document.addEventListener("glucose:update", update);
    return () => document.removeEventListener("glucose:update", update);
  }, []);
  if (!glucose) return null;
  return (
    <span class={css.glucoseBadge} data-status={glucose.status} role="status" aria-label={t("glucose.current")}>
      <strong>{glucose.value}</strong>
      {glucose.trend && <small>{glucose.trend}</small>}
    </span>
  );
}
