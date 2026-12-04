// Saving from the entry form (web/ui/entry.tsx): the request for /api/entry, the toast that reports it,
// and the basal dose saved on its own. An unanswered save stays on the device (web/ui/unsent.tsx).

import type { BasalSaved, DoseView, EntrySaved } from "../api.ts";
import { sliderUnits } from "./dose.tsx";
import { certaintyValue, doseShown, type FormState, previewBody } from "./entry-state.ts";
import { t } from "./i18n.ts";
import { ApiError, glNum, NO_ANSWER, num, post, UNIT } from "./lib.tsx";
import { sportValues } from "./sport.tsx";
import { dropUnsent, keepUnsent, type UnsentPayload } from "./unsent.tsx";

/** Marks an unanswered save as kept on the device (web/ui/unsent.tsx) in its message. */
export function keptUnsent(error: unknown, path: string, payload: UnsentPayload): void {
  if (error instanceof ApiError && error.code != null && NO_ANSWER.has(error.code)) {
    keepUnsent(path, payload);
    error.message = t("unsent.kept", { error: error.message });
  }
}

// A basal dose with its own event id, kept until it is saved so a retry cannot store it twice.
export async function saveBasal(
  at: string,
  units: number,
  notes = "",
  pending: { id?: string | null } = {},
): Promise<BasalSaved> {
  const event_id = pending.id || crypto.randomUUID();
  pending.id = event_id;
  const payload = { at, units, event_id, notes };
  let result: BasalSaved;
  try {
    result = await post<BasalSaved>("/api/basal", payload);
  } catch (error) {
    keptUnsent(error, "/api/basal", payload);
    throw error;
  }
  dropUnsent(event_id);
  pending.id = null;
  return result;
}

export const deleteBasal = (id: string) => post("/api/basal/delete", { id });

/** The event ids of an entry being saved, kept until it is saved so a retry cannot store it twice. */
export interface PendingIds {
  event: string | null;
  basal: { id?: string | null };
}

/** One request saves the entry, the basal riding along and the confirmed sport. */
export function entryPayload(
  s: FormState,
  {
    day,
    today,
    at,
    help,
    basalUnits,
    pending,
  }: { day: string; today: string; at: string; help: DoseView | null; basalUnits: number; pending: PendingIds },
) {
  const mode = s.kind;
  const carbs = mode === "meal" ? Number(s.carbs || 0) : 0;
  const insulin = mode === "meal" ? Number(s.insulin || 0) : 0;
  const chosenOption =
    mode === "meal" && s.doseChoice && help ? help.options.find(option => option.variant === s.doseChoice) : null;
  const chosen = chosenOption?.units ?? null;
  const sport = sportValues(s.sportFx);
  return {
    ...previewBody(s, { day, today }),
    at,
    carbs: s.carbs,
    insulin: s.insulin,
    with_basal: basalUnits > 0,
    sport_kind: s.sportKind,
    // Only an own value is stored on the session; Standard keeps following the setting of its kind.
    sport_effect_mgdl: mode === "exercise" && sport.change !== null ? String(sport.change) : null,
    sport_minutes: mode === "exercise" ? sport.minutes : null,
    duration_minutes: s.duration || 0,
    notes: s.notes,
    carbs_certainty: carbs > 0 ? certaintyValue(s) : null,
    fast: carbs > 0 && s.fast,
    event_id: pending.event || crypto.randomUUID(),
    basal_event_id: basalUnits > 0 ? pending.basal.id || crypto.randomUUID() : null,
    dose_check: chosen != null && Number(chosen) === insulin ? help?.check : null,
    dose_variant: s.doseChoice || null,
    dose_shown: chosenOption && Number(chosenOption.units) === insulin ? doseShown(chosenOption) : null,
    // A split meal dosed on the slider: the total, of which the insulin field holds the first part.
    dose_total_units:
      mode === "meal" && help?.slider?.first_percent != null && s.slider?.follow !== false
        ? sliderUnits(help.slider, s.slider)
        : null,
    // What the agent's estimate named; the carbs themselves are whatever the form holds now.
    ...(mode === "meal" && carbs > 0 && s.agent
      ? {
          dish_name: s.agent.dish_name,
          description: s.agent.description,
          agent_session: s.agent.session_id,
          portion: s.agent.portion ?? 1,
        }
      : {}),
  };
}

/** The toast after a save: what was saved, a split's later part and how the basal fared. */
export function savedMessage(result: EntrySaved, carbs: number, insulin: number): string {
  const basal = result.basal;
  const what =
    (result.kind === "exercise"
      ? t("sport.sport")
      : [
          result.finger_mgdl != null ? t("entry.bg", { value: glNum(result.finger_mgdl, 0) }) : "",
          carbs > 0 ? `${num(carbs, 0)} g` : "",
          insulin > 0 ? `${num(insulin, 2)} ${UNIT.insulin}` : "",
        ]
          .filter(Boolean)
          .join(" + ")) + (basal ? ` + ${t("entryKind.basal")} ${num(basal.units, 1)} ${UNIT.insulin}` : "");
  return (
    t("entry.saved", { what }) +
    (result.split_units
      ? ` · ${t("entry.splitNoted", { units: num(result.split_units, 1), unit: UNIT.insulin })}`
      : "") +
    (basal && !basal.nightscout_synced ? ` · ${t("entry.basalLocal")}` : "") +
    (result.basal_error ? ` · ${t("entry.basalError", { error: result.basal_error })}` : "")
  );
}
