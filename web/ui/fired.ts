// Fire and forget (user request 2026-12-03): the meal chat sends a turn that the server estimates and then
// saves as a meal without insulin on its own (agent.fired_entry), and the chat closes at once, so the app may
// be closed. The page remembers each such request here and asks for its outcome when it opens, comes back to
// the foreground, or every few seconds while it stays open: a saved meal is announced and the day reloads; a
// failed one goes back into the meal chat's draft (its words and photos, or the estimate if only saving
// failed), so nothing typed or photographed is lost.

import type { AgentJob } from "../api.ts";
import type { Num } from "../types.ts";
import { CHAT_ENTRY, type Draft, dropDraft, loadDraft, saveDraft } from "./drafts.ts";
import { api } from "./lib.tsx";

const KEY = "firedEstimates";
const turnKey = (id: string) => `fired:${id}`;

/** A fired turn as the chat sent it: its request id, the estimate it continued, words and photos. */
export interface FiredTurn {
  id: string;
  session: string | null;
  text: string;
  photos: string[];
}

export type FiredOutcome =
  | { kind: "saved"; carbs: Num | null; dish: string | null }
  | { kind: "failed"; error: string | null; restored: boolean };

function pendingIds(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function keepIds(ids: string[]) {
  try {
    if (ids.length) localStorage.setItem(KEY, JSON.stringify(ids));
    else localStorage.removeItem(KEY);
  } catch {
    /* Without storage the outcome is only seen in the day. */
  }
}

export async function rememberFired(turn: FiredTurn): Promise<void> {
  keepIds([...pendingIds().filter(id => id !== turn.id), turn.id]);
  await saveDraft(turnKey(turn.id), { ...turn });
}

export const firedPending = (): boolean => pendingIds().length > 0;

async function outcome(id: string, state: AgentJob): Promise<FiredOutcome | null> {
  if (state.status === "running") return null;
  const turn = await loadDraft<FiredTurn & Draft>(turnKey(id));
  if (state.status === "done")
    return {
      kind: "saved",
      carbs: state.saved?.carbs ?? state.result?.estimate.carbs_g ?? null,
      dish: state.result?.estimate.dish?.name || null,
    };
  // Back into the meal chat, unless it holds another draft already.
  const estimated = state.status === "error" ? state.session_id || null : null;
  let restored = false;
  if (turn && !(await loadDraft(CHAT_ENTRY))) {
    await saveDraft(CHAT_ENTRY, {
      session: estimated || turn.session,
      // An estimate that was made keeps the photos and words in its session already.
      text: estimated ? "" : turn.text,
      photos: estimated ? [] : turn.photos,
    });
    restored = true;
  }
  return { kind: "failed", error: state.status === "error" ? state.error : null, restored };
}

let checking: Promise<FiredOutcome[]> | null = null;

/** The outcomes of fired turns that finished since the last check (one check at a time). */
export function checkFired(): Promise<FiredOutcome[]> {
  if (!firedPending()) return Promise.resolve([]);
  checking ??= (async () => {
    const found: FiredOutcome[] = [];
    for (const id of pendingIds()) {
      let state: AgentJob;
      try {
        state = await api<AgentJob>(`/api/agent/job?id=${encodeURIComponent(id)}`);
      } catch {
        continue; /* No connection: asked again later. */
      }
      const result = await outcome(id, state);
      if (!result) continue;
      found.push(result);
      dropDraft(turnKey(id));
      keepIds(pendingIds().filter(other => other !== id));
    }
    return found;
  })().finally(() => {
    checking = null;
  });
  return checking;
}
