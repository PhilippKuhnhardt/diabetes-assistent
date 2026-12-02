// Types the page's modules share that are not an API answer (those are in api.ts).

/** A number the server sends as JSON number or, for a Decimal, as text. */
export type Num = number | string;

/** Carb certainty of an entry: weighed, known or unsure. */
export type Certainty = "weighed" | "known" | "unsure";

/** The meal kinds, by clock time. */
export type MealKind = "breakfast" | "lunch" | "dinner";

export type { Settings } from "./api.ts";

/** What the top bar shows of the current glucose (app.tsx publishGlucose). */
export interface PublishedGlucose {
  value: string;
  status: string | undefined;
  trend: string;
}

declare global {
  interface Window {
    currentGlucose?: PublishedGlucose;
  }
}
