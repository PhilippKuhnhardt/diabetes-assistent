// Settings the whole page draws with (glucose limits), set from /api/settings by app.tsx loadSettings
// before the first render. Components read them at render time.
import type { Settings } from "../types.ts";
import { setSportKinds } from "./lib.tsx";

export const prefs = { lowMgdl: 70, highMgdl: 250 };

export function setPrefs(settings: Settings | null | undefined): void {
  if (!settings) return;
  prefs.lowMgdl = Number(settings.low_limit_mgdl ?? 70);
  prefs.highMgdl = Number(settings.high_limit_mgdl ?? 250);
  setSportKinds(settings);
}
