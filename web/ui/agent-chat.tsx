// The meal agent as a chat (concept 2026-11-18): photos and words in, the agent's answers as bubbles,
// and at the end the user scales the agent's portion on a slider (carbs, fat and protein alike), sets how sure
// they are, fat-rich and fast, and takes that value over. Nothing is saved here: "übernehmen" only
// fills the form the chat was opened from, and the dose help calculates as always.

import { Fragment, type JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AgentJob, AgentSession, AgentView, ConversationRow, Estimate, EstimateResult } from "../api.ts";
import type { Certainty, Num } from "../types.ts";
import css from "./agent-chat.module.css";
import { type Draft, dropDraft, loadDraft, saveDraft } from "./drafts.ts";
import { rememberFired } from "./fired.ts";
import { GlucoseBadge } from "./glucose.tsx";
import { t } from "./i18n.ts";
import { api, errorCode, errorText, NO_ANSWER, num, toast } from "./lib.tsx";
import { CERTAINTY_LEVELS, CertaintySlider, FactorChips } from "./meal-fields.tsx";
import { canRecord, photoDataURL, recordingToWav, startRecording } from "./media.ts";

type ChatIconName = "camera" | "mic" | "stop" | "send";

const Icon = ({ name }: { name: ChatIconName }) => {
  const paths: Record<ChatIconName, string> = {
    camera: "M4 8h3l2-3h6l2 3h3v11H4z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z M5 11a7 7 0 0 0 14 0 M12 18v3",
    stop: "M7 7h10v10H7z",
    send: "M12 19V5 M6 11l6-6 6 6",
  };
  return (
    <svg
      class="ui-icon"
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
};

// The portion to take over: the agent's carbs, fat and protein with their kcal, and
// a slider that scales all of them alike ("it was 0.8× the portion"), since the agent gets the mix right more
// often than the amount. It snaps to 1×; the agent's carb range shows as a hint.
export interface PortionValues {
  carbs: number;
  fat: number | null;
  protein: number | null;
  kcal: number | null;
}

export const portionValues = (
  estimate: Pick<Estimate, "carbs_g" | "fat_g" | "protein_g">,
  portion: number,
): PortionValues => {
  const scale = (value: number | null | undefined) => (value == null ? null : Math.round(Number(value) * portion));
  const carbs = Math.round(Number(estimate.carbs_g) * portion),
    fat = scale(estimate.fat_g),
    protein = scale(estimate.protein_g);
  return {
    carbs,
    fat,
    protein,
    kcal: fat == null || protein == null ? null : Math.round((4 * carbs + 9 * fat + 4 * protein) / 10) * 10,
  };
};

export function PortionPick({
  estimate,
  portion,
  previous,
  onChange,
  children,
}: {
  estimate: Estimate;
  portion: number;
  previous: Num | null | undefined;
  onChange: (portion: number) => void;
  children?: JSX.Element;
}) {
  const values = portionValues(estimate, portion);
  const ratio = (grams: number | null | undefined) =>
    estimate.carbs_g > 0 && grams != null ? grams / estimate.carbs_g : 1;
  const low = Math.min(0.5, Math.floor(ratio(estimate.carbs_low_g) * 20) / 20);
  const high = Math.max(1.5, Math.ceil(ratio(estimate.carbs_high_g) * 20) / 20);
  const at = (value: number) => `${(((value - low) / (high - low)) * 100).toFixed(1)}%`;
  const snap = (value: number) => (Math.abs(value - 1) <= 0.03 ? 1 : Math.round(value * 20) / 20);
  const factor = (value: number) => `${num(value, 2)}×`;
  const note = [
    portion === 1 ? t("chat.estimate") : t("chat.ofEstimate", { factor: factor(portion) }),
    estimate.carbs_low_g != null ? t("chat.carbRange", { low: estimate.carbs_low_g, high: estimate.carbs_high_g }) : "",
    previous != null && previous !== "" && Number(previous) !== values.carbs
      ? t("chat.before", { grams: num(previous, 1) })
      : "",
  ].filter(Boolean);
  return (
    <div class="carb-pick">
      <div class={css.carbPickValue}>
        <strong>{values.carbs} g</strong>
        <span class={css.carbNote}>{note.join(" · ")}</span>
        {children}
      </div>
      <p class={css.portionValues}>
        {[
          values.fat != null ? t("chat.fat", { grams: values.fat }) : "",
          values.protein != null ? t("chat.protein", { grams: values.protein }) : "",
          values.kcal != null ? `${values.kcal} kcal` : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <div class={css.carbRange}>
        <input
          type="range"
          min={low}
          max={high}
          step="0.05"
          value={portion}
          aria-label={t("chat.portion")}
          style={{ "--fill": at(portion) }}
          onInput={event => onChange(snap(Number(event.currentTarget.value)))}
        />
        {(
          [
            [low, "start"],
            [1, "mid"],
            [high, "end"],
          ] as const
        ).map(([value, align]) => (
          <button
            key={align}
            type="button"
            class={align === "mid" ? css.carbTick : `${css.carbTick} ${css[align]}`}
            style={align === "mid" ? { left: at(value) } : undefined}
            onClick={() => onChange(value)}
          >
            {align === "mid" ? <b>{factor(value)}</b> : factor(value)}
          </button>
        ))}
      </div>
    </div>
  );
}

function EstimateDetails({ estimate }: { estimate: Estimate }) {
  const extra = estimate.items.length + (estimate.lookups?.length || 0) + (estimate.sources?.length || 0);
  return (
    <>
      {estimate.dish && (
        <p class={css.chatDish}>
          {t("common.dish")}: <strong>{estimate.dish.name}</strong>
          {estimate.dish.new && (
            <>
              {" "}
              <span class="outlier-badge">{t("chat.new")}</span>
            </>
          )}
          {estimate.dish.hint && (
            <>
              <br />
              <small>{estimate.dish.hint}</small>
            </>
          )}
        </p>
      )}
      {estimate.history_adjustment_g ? (
        <p class={css.chatNote}>
          {t("chat.historyAdjustment", {
            grams: (estimate.history_adjustment_g > 0 ? "+" : "−") + Math.abs(estimate.history_adjustment_g),
          })}
        </p>
      ) : null}
      {extra > 0 && (
        <details>
          <summary>
            {[
              estimate.items.length ? t("chat.items", { count: estimate.items.length }) : "",
              estimate.lookups?.length ? t("chat.lookups", { count: estimate.lookups.length }) : "",
            ]
              .filter(Boolean)
              .join(" · ") || t("chat.sources")}
          </summary>
          {estimate.items.length > 0 && (
            <ul class={css.chatItems}>
              {estimate.items.map(item => (
                <li key={item.name + item.amount}>
                  <span>
                    {item.name}
                    {item.amount && (
                      <>
                        {" "}
                        <small>{item.amount}</small>
                      </>
                    )}
                  </span>
                  <b>{num(Math.round(item.carbs_g), 1)} g</b>
                </li>
              ))}
            </ul>
          )}
          {estimate.lookups?.length ? (
            <ul class={css.chatLookups}>
              {estimate.lookups.map(line => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}
          {estimate.sources?.length ? (
            <p class={css.chatNote}>
              {t("chat.sources")}:{" "}
              {estimate.sources.map((source, index) => (
                <Fragment key={source.url}>
                  {index ? ", " : ""}
                  <a href={source.url} target="_blank" rel="noopener noreferrer">
                    {source.title || new URL(source.url).hostname}
                  </a>
                </Fragment>
              ))}
            </p>
          ) : null}
        </details>
      )}
    </>
  );
}

// A sent photo as the page loads it, or a data URL while the message is still on its way.
const photoSrc = (session: string | null, photo: number | string) =>
  typeof photo === "string" ? photo : `/api/agent/photo?session=${encodeURIComponent(session ?? "")}&n=${photo}`;

/** A row as the chat draws it: the server's rows plus the message still on its way (photos as data URLs). */
type ChatRow =
  | Exclude<ConversationRow, { role: "user" }>
  | { role: "user"; text: string; photos: (number | string)[]; pending?: boolean };

/** The message on its way: its request id, words and photos (data URLs). */
interface SentTurn {
  id: string;
  text: string;
  photos: string[];
}

/** What the chat keeps in IndexedDB until it is taken over or thrown away. */
type ChatDraft = Draft & {
  session?: string | null;
  text?: string;
  photos?: string[];
  job?: SentTurn | null;
  picks?: { session: string; portion: number; level: number; fast: boolean } | null;
};

/** What a fired turn saves besides the estimate: the form's surcharge choice and its place (agent.fired_entry). */
export interface FireOptions {
  surcharge_mode: "fpe" | "static";
  place_id: number | "none" | null;
}

/** What "übernehmen" hands to the form: the picked portion of the estimate and the marks set. */
export interface ChatResult {
  session: string | null;
  estimate: Estimate;
  carbs: number;
  portion: number;
  fat_g: number | null;
  protein_g: number | null;
  certainty: Certainty;
  fat_protein: boolean;
  fast: boolean;
}

function Bubbles({
  conversation,
  estimate,
  busy,
  session,
}: {
  conversation: ChatRow[];
  estimate: Estimate | null;
  busy: boolean;
  session: string | null;
}) {
  const lastAnswer = conversation.map(row => row.role).lastIndexOf("assistant");
  return (
    <div class={css.chatBubbles} aria-live="polite">
      {!conversation.length && !busy && <p class={css.chatEmpty}>{t("chat.empty")}</p>}
      {conversation.map((row, index) =>
        row.role === "user" ? (
          <div key={`me-${index}`} class={`${css.chatTurn} ${css.me}${row.pending ? ` ${css.pending}` : ""}`}>
            {row.photos.length > 0 && (
              <div class={css.chatTurnPhotos}>
                {row.photos.map((photo, n) => (
                  <img key={n} src={photoSrc(session, photo)} alt={t("chat.photo", { n: n + 1 })} />
                ))}
              </div>
            )}
            {row.text && <div class={`${css.bubble} ${css.me}`}>{row.text}</div>}
          </div>
        ) : index === lastAnswer ? (
          <div key={`ai-${index}`} class={`${css.bubble} ${css.ai} ${css.latest}`}>
            <b>{row.carbs_g} g</b>
            {row.carbs_low_g != null && (
              <span class={css.muted}>
                {" "}
                · {row.carbs_low_g}–{row.carbs_high_g} g
              </span>
            )}
            {row.reasoning && <p>{row.reasoning}</p>}
            {row.question && <p class={css.chatQuestion}>{row.question}</p>}
            {estimate && <EstimateDetails estimate={estimate} />}
          </div>
        ) : (
          <div key={`ai-${index}`} class={`${css.bubble} ${css.ai} ${css.earlier}`}>
            <b>{row.carbs_g} g</b>
            {row.carbs_low_g != null && (
              <span class={css.muted}>
                {" "}
                · {row.carbs_low_g}–{row.carbs_high_g} g
              </span>
            )}
          </div>
        ),
      )}
      {busy && <div class={css.chatTyping}>{t("chat.estimating")}</div>}
    </div>
  );
}

// One chat per opening, the same wherever it opens (correcting a saved meal and the
// first estimate must not differ). With `sessionId` (an estimate already taken over) or `eventId` (a
// saved meal's card) the earlier estimate continues. `draftKey` keeps what is typed, picked and sent
// (web/ui/drafts.ts) until it is taken over or thrown away, so a reload or a closed chat loses nothing;
// `guard.check()` is what closing asks first (user request 2026-11-28: "Daten gehen verloren").
export function MealChat({
  info,
  eventId,
  sessionId,
  initialText,
  previousCarbs,
  context,
  draftKey,
  guard,
  fire,
  onApply,
  onClose,
}: {
  info: AgentView | null;
  eventId?: string | null;
  sessionId?: string | null;
  initialText?: string;
  previousCarbs?: Num | null;
  context: () => { at: string | null; placeId: number | string | null };
  draftKey?: string | null;
  guard?: { check: () => boolean };
  // "Fire and forget" from the entry form: send, let the server estimate and save without insulin, close.
  fire?: { options: () => FireOptions; onFired: () => void };
  onApply: (result: ChatResult) => void;
  onClose: () => void;
}) {
  // Photos picked for the next message (data URLs); sent ones live in the conversation rows.
  const [photos, setPhotos] = useState<string[]>([]);
  const [sentPhotos, setSentPhotos] = useState(0);
  const [session, setSession] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [conversation, setConversation] = useState<ConversationRow[]>([]);
  const [text, setText] = useState(initialText || "");
  // The message on its way: { id, text, photos }. Its answer is fetched until it arrives (sendTurn).
  const [job, setJob] = useState<SentTurn | null>(null);
  const [loading, setLoading] = useState(true);
  const [recording, setRecording] = useState<{ stop: (drop?: boolean) => void } | null>(null);
  const [voiceStatus, setVoiceStatus] = useState("");
  const [portion, setPortion] = useState<number | null>(null);
  const [level, setLevel] = useState(1);
  const [fat, setFat] = useState(false);
  const [fast, setFast] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  // The estimate as it was when the chat opened; a newer one is lost when the chat closes untaken.
  const opened = useRef<{ session: string | null; rows: number }>({ session: null, rows: 0 });
  const busy = Boolean(job);
  const [firing, setFiring] = useState(false);
  const perMessage = info?.limits?.photos || 10;
  const photoRoom = Math.min(
    perMessage - photos.length,
    (info?.limits?.session_photos || 20) - sentPhotos - photos.length,
  );
  const followUp = Boolean(session);
  // The field grows with the text; Safari has no field-sizing yet, so set the height by hand there.
  useEffect(() => {
    const node = field.current;
    if (!node || CSS.supports("field-sizing", "content")) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight + 2, 140)}px`;
  }, [text]);

  const takeEstimate = (result: Estimate, rows: ConversationRow[]) => {
    setEstimate(result);
    setConversation(rows);
    setPortion(result.portion ?? 1);
    setLevel(Math.max(0, CERTAINTY_LEVELS.indexOf(result.certainty)));
    setFat(Boolean(result.fat_protein));
    setFast(Boolean(result.fast));
  };
  const takeTurn = (data: Pick<EstimateResult, "session_id" | "photos" | "estimate" | "conversation">) => {
    setSession(data.session_id);
    setSentPhotos(data.photos || 0);
    takeEstimate(data.estimate, data.conversation || []);
  };

  // A failed message goes back into the field, photos first.
  const giveBack = (sent: SentTurn, message: string) => {
    setJob(null);
    setText(current => (current.trim() ? current : sent.text));
    setPhotos(current => [...sent.photos, ...current].slice(0, perMessage));
    if (message) toast(message, true);
  };

  // The answer to a message is fetched until it is there: a phone that locks or switches apps loses
  // the open request, but the server keeps working and keeps the answer (agent.estimate_request).
  async function awaitTurn(sent: SentTurn, posted: AgentJob | null) {
    let state = posted;
    const giveUp = Date.now() + 15 * 60000;
    while (mounted.current) {
      if (state?.status === "done" && state.result) {
        setJob(null);
        takeTurn(state.result);
        return;
      }
      if (state?.status === "error") {
        giveBack(sent, state.error);
        return;
      }
      if (state?.status === "unknown" || (state?.status === "done" && !state.result)) {
        giveBack(sent, t("chat.lost"));
        return;
      }
      if (Date.now() > giveUp) {
        giveBack(sent, t("chat.lost"));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (!mounted.current) return;
      try {
        state = await api<AgentJob>(`/api/agent/job?id=${encodeURIComponent(sent.id)}`);
      } catch {
        state = null; /* No connection right now: ask again. */
      }
    }
  }

  // Opening: an earlier estimate (the form's or the meal's) and what the draft kept, a message still on
  // its way included, so a second plate is told as a correction instead of starting over.
  useEffect(() => {
    let draft: ChatDraft | null = null;
    (async () => {
      draft = draftKey ? await loadDraft<ChatDraft>(draftKey) : null;
      const continued = draft?.session || sessionId;
      if (continued || eventId) {
        try {
          const data = await api<AgentSession>(
            "/api/agent/session?" +
              (continued
                ? `session_id=${encodeURIComponent(continued)}`
                : `event_id=${encodeURIComponent(eventId ?? "")}`),
          );
          const earlier = data.session;
          if (mounted.current && earlier?.can_continue && earlier.estimate) {
            takeTurn({
              session_id: earlier.session_id,
              photos: earlier.photos,
              estimate: earlier.estimate,
              conversation: earlier.conversation,
            });
            setText("");
            if (!draft?.session || draft.session === sessionId)
              opened.current = { session: earlier.session_id, rows: earlier.conversation.length };
          }
        } catch (error) {
          toast(errorText(error), true);
        }
      }
      if (!mounted.current) return;
      if (draft) {
        if (draft.text != null) setText(draft.text);
        if (draft.photos?.length) setPhotos(draft.photos);
        if (draft.picks && draft.session && draft.picks.session === draft.session) {
          setPortion(draft.picks.portion);
          setLevel(draft.picks.level);
          setFast(draft.picks.fast);
        }
      }
      setLoading(false);
      const pending = draft?.job;
      if (pending) {
        setJob(pending);
        let state: AgentJob | null = null;
        try {
          state = await api<AgentJob>(`/api/agent/job?id=${encodeURIComponent(pending.id)}`);
        } catch {
          /* Asked again below. */
        }
        awaitTurn(pending, state);
      }
    })();
    return () => {
      mounted.current = false;
    };
  }, []);

  // Everything worth keeping goes to the draft (a moment after the last change: photos are large).
  useEffect(() => {
    if (loading || !draftKey) return;
    const timer = setTimeout(() => {
      const keep =
        (text.trim() !== "" && text !== (initialText || "")) ||
        photos.length ||
        job ||
        (session && session !== opened.current.session);
      if (!keep && !(session && portion != null)) {
        dropDraft(draftKey);
        return;
      }
      saveDraft(draftKey, {
        session,
        text,
        photos,
        job,
        picks: session && portion != null ? { session, portion, level, fast } : null,
      } satisfies ChatDraft);
    }, 300);
    return () => clearTimeout(timer);
  }, [loading, text, photos, job, session, portion, level, fast]);

  // What closing without taking over would lose: words or photos not sent, a message on its way, or an
  // answer newer than the one the chat opened with.
  const unsaved = () =>
    Boolean(
      (text.trim() !== "" && text !== (initialText || "")) ||
        photos.length ||
        job ||
        (estimate && (session !== opened.current.session || conversation.length !== opened.current.rows)),
    );
  const mayClose = () => {
    if (unsaved() && !window.confirm(t("chat.loseConfirm"))) return false;
    if (draftKey) dropDraft(draftKey);
    return true;
  };
  if (guard) guard.check = mayClose;
  const close = () => {
    if (mayClose()) onClose();
  };

  // Closing the chat drops a running recording.
  const live = useRef<{ stop: (drop?: boolean) => void } | null>(null);
  live.current = recording;
  useEffect(() => () => live.current?.stop(true), []);
  useEffect(() => {
    const node = scroller.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [conversation.length, busy]);

  async function addPhotos(event: JSX.TargetedEvent<HTMLInputElement>) {
    const files = [...(event.currentTarget.files ?? [])].slice(0, Math.max(0, photoRoom));
    event.currentTarget.value = "";
    try {
      for (const file of files) {
        // One at a time, so each shows (and is kept in the draft) as soon as it is ready.
        const photo = await photoDataURL(file);
        setPhotos(current => [...current, photo].slice(0, perMessage));
      }
    } catch (error) {
      toast(errorText(error), true);
    }
  }

  // A message shows up in the chat at once and stays there marked as pending until the answer comes;
  // a failed send puts the words and photos back into the field.
  async function send() {
    if (busy) return;
    const words = text.trim();
    const sending = photos;
    if (!words && !sending.length) {
      toast(followUp ? t("chat.needFollowUp") : t("chat.needInput"), true);
      return;
    }
    const { at, placeId } = context();
    const sent: SentTurn = { id: crypto.randomUUID(), text: words, photos: sending };
    setJob(sent);
    setText("");
    setPhotos([]);
    let state: AgentJob | null = null;
    try {
      state = await api<AgentJob>("/api/agent/estimate", {
        method: "POST",
        body: JSON.stringify({
          request_id: sent.id,
          ...(followUp ? { session_id: session } : {}),
          text: words,
          photos: sending,
          at,
          place_id: placeId,
        }),
      });
    } catch (error) {
      // Without an answer the message may still have arrived: asking for it tells.
      if (!NO_ANSWER.has(errorCode(error) ?? "")) {
        giveBack(sent, errorText(error));
        return;
      }
    }
    awaitTurn(sent, state);
  }

  // Fire and forget (user request 2026-12-03): the server estimates and saves the meal without insulin on its
  // own, so the chat closes as soon as the message has arrived and the app may be closed. web/ui/fired.ts
  // asks for the outcome later; a failure comes back into this chat.
  // Without anything new it saves the estimate shown, with the portion, certainty and Schnell picked here.
  async function fireAndForget() {
    if (busy || firing || !fire) return;
    const words = text.trim();
    const sending = photos;
    const saveOnly = !words && !sending.length;
    if (saveOnly && !(estimate && session && portion != null)) {
      toast(t("chat.needInput"), true);
      return;
    }
    const { at, placeId } = context();
    const sent: SentTurn = { id: crypto.randomUUID(), text: words, photos: sending };
    setFiring(true);
    if (!saveOnly) {
      setJob(sent);
      setText("");
      setPhotos([]);
    }
    const giveBackFired = (message: string) => {
      setFiring(false);
      if (saveOnly) toast(message, true);
      else giveBack(sent, message);
    };
    let state: AgentJob | null = null;
    try {
      state = await api<AgentJob>("/api/agent/estimate", {
        method: "POST",
        body: JSON.stringify({
          request_id: sent.id,
          ...(followUp ? { session_id: session } : {}),
          text: words,
          photos: sending,
          at,
          place_id: placeId,
          save_entry: {
            ...fire.options(),
            ...(saveOnly ? { portion, certainty: CERTAINTY_LEVELS[level], fast } : {}),
          },
        }),
      });
    } catch (error) {
      if (!NO_ANSWER.has(errorCode(error) ?? "")) {
        giveBackFired(errorText(error));
        return;
      }
      // Without an answer it may still have arrived: only a running (or finished) request may close the chat.
      try {
        state = await api<AgentJob>(`/api/agent/job?id=${encodeURIComponent(sent.id)}`);
      } catch {
        state = null;
      }
    }
    if (!mounted.current) return;
    if (!state || state.status === "unknown") {
      giveBackFired(t("chat.fireLost"));
      return;
    }
    if (state.status === "error") {
      giveBackFired(state.error);
      return;
    }
    await rememberFired({ id: sent.id, session, text: words, photos: sending });
    if (draftKey) dropDraft(draftKey);
    fire.onFired();
  }

  async function toggleVoice() {
    if (recording) {
      recording.stop();
      setRecording(null);
      return;
    }
    try {
      const handle = await startRecording(async blob => {
        setRecording(null);
        if (!blob) {
          setVoiceStatus("");
          return;
        }
        setVoiceStatus(t("chat.transcribing"));
        try {
          const data = await api<{ text: string }>("/api/agent/transcribe", {
            method: "POST",
            timeout: null,
            body: JSON.stringify({ audio: await recordingToWav(blob), format: "wav" }),
          });
          setText(current => (current.trim() ? `${current.trim()} ` : "") + data.text);
          setVoiceStatus(data.text ? "" : t("chat.notUnderstood"));
          field.current?.focus();
        } catch (error) {
          setVoiceStatus("");
          toast(errorText(error) || t("chat.recordingFailed"), true);
        }
      });
      setRecording(handle);
      setVoiceStatus(t("chat.recording"));
    } catch {
      toast(t("chat.micDenied"), true);
    }
  }

  const picked = estimate && portion != null ? portionValues(estimate, portion) : null;
  function apply() {
    if (!estimate || !picked || portion == null) return;
    if (draftKey) dropDraft(draftKey);
    onApply({
      session,
      estimate,
      carbs: picked.carbs,
      portion,
      fat_g: picked.fat,
      protein_g: picked.protein,
      certainty: CERTAINTY_LEVELS[level],
      fat_protein: fat,
      fast,
    });
  }

  const voice = info?.transcribe_available && canRecord();
  const placeholder = followUp ? t("chat.placeholderFollowUp") : t("chat.placeholder");
  const ready = Boolean(text.trim() || photos.length);
  const onKey = (event: JSX.TargetedKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  };

  return (
    <div class={css.mealChat}>
      <div class={`section-head ${css.chatHead}`}>
        <div class={css.chatTitle}>
          <h2 id="agent-dialog-title">{t("entry.food")}</h2>
          <GlucoseBadge />
        </div>
        <button type="button" class={`quiet ${css.chatClose}`} aria-label={t("common.close")} onClick={close}>
          ×
        </button>
      </div>
      <div class={css.chatBody} ref={scroller}>
        {loading ? (
          <p class={css.chatTyping}>{t("common.loading")}</p>
        ) : (
          <Bubbles
            conversation={
              job
                ? [...conversation, { role: "user" as const, text: job.text, photos: job.photos, pending: true }]
                : conversation
            }
            estimate={estimate}
            busy={busy}
            session={session}
          />
        )}
      </div>
      <div class={css.chatFoot}>
        {picked && estimate && portion != null && (
          <div class={css.chatPick}>
            <PortionPick estimate={estimate} portion={portion} previous={previousCarbs} onChange={setPortion}>
              <span class="entry-chips">
                <FactorChips fast={fast} onFast={setFast} />
              </span>
            </PortionPick>
            <CertaintySlider level={level} onChange={setLevel} />
          </div>
        )}
        {photos.length > 0 && (
          <div class={css.chatPhotos} role="group" aria-label={t("chat.nextPhotos")}>
            {photos.map((photo, index) => (
              <figure key={photo.slice(-24) + index}>
                <img src={photo} alt={t("chat.newPhoto", { n: index + 1 })} />
                <button
                  type="button"
                  class="quiet"
                  aria-label={t("chat.removePhoto", { n: index + 1 })}
                  onClick={() => setPhotos(photos.filter((_, other) => other !== index))}
                >
                  ×
                </button>
              </figure>
            ))}
          </div>
        )}
        <div class={css.chatInput}>
          {photoRoom > 0 && (
            <label class={css.roundButton} aria-label={t("chat.addPhoto")} title={t("chat.photoTitle")}>
              <Icon name="camera" />
              <input type="file" accept="image/*" multiple hidden onChange={addPhotos} />
            </label>
          )}
          <textarea
            ref={field}
            rows={1}
            maxlength={2000}
            placeholder={placeholder}
            aria-label={followUp ? t("chat.answerLabel") : t("card.description")}
            value={text}
            onInput={event => setText(event.currentTarget.value)}
            onKeyDown={onKey}
          />
          {estimate && ready ? (
            <button
              type="button"
              class={`${css.roundButton} ${css.send}`}
              aria-label={t("chat.send")}
              disabled={busy}
              onClick={send}
            >
              <Icon name="send" />
            </button>
          ) : (
            voice && (
              <button
                type="button"
                class={css.roundButton}
                aria-label={recording ? t("chat.stopRecording") : t("chat.speak")}
                aria-pressed={Boolean(recording)}
                onClick={toggleVoice}
              >
                <Icon name={recording ? "stop" : "mic"} />
              </button>
            )
          )}
        </div>
        {voiceStatus && (
          <p class={`hint ${css.chatVoice}`} role="status">
            {voiceStatus}
          </p>
        )}
        {/* One row (user feedback 2026-12-03): the main action and, from the entry form, "Nur eintragen". */}
        <div class={css.chatActions}>
          {estimate && ready ? (
            // Words or photos not sent yet: the big button sends them, so a tap on it cannot take the older
            // estimate over and close the chat without them (user request 2026-11-30).
            <button type="button" class={`primary ${css.chatApply}`} disabled={busy} onClick={send}>
              {t("chat.sendFollowUp")}
            </button>
          ) : estimate ? (
            <button type="button" class={`primary ${css.chatApply}`} disabled={busy} onClick={apply}>
              {t("chat.apply", { grams: picked?.carbs })}
            </button>
          ) : (
            <button type="button" class={`primary ${css.chatApply}`} disabled={busy || loading} onClick={send}>
              {busy ? t("chat.estimating") : t("chat.estimateButton")}
            </button>
          )}
          {fire && (
            <button
              type="button"
              class={css.chatFire}
              title={t("chat.fireHint")}
              aria-label={t("chat.fireHint")}
              disabled={busy || firing || loading || !(ready || estimate)}
              onClick={fireAndForget}
            >
              {t("chat.fire")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
