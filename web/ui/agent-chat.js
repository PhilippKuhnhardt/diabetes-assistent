// The meal agent as a chat (concept 2026-11-18): photos and words in, the agent's answers as bubbles,
// and at the end the user scales the agent's portion on a slider (carbs, fat and protein alike), sets how sure
// they are, fat-rich and fast, and takes that value over. Nothing is saved here: "übernehmen" only
// fills the form the chat was opened from, and the dose help calculates as always.

import { dropDraft, loadDraft, saveDraft } from "./drafts.js";
import { GlucoseBadge } from "./glucose.tsx";
import { html, useEffect, useRef, useState } from "./html.js";
import { t } from "./i18n.js";
import { api, NO_ANSWER, num, toast } from "./lib.js";
import { CERTAINTY_LEVELS, CertaintySlider, FactorChips } from "./meal-fields.js";
import { canRecord, photoDataURL, recordingToWav, startRecording } from "./media.js";

const Icon = ({ name }) => {
  const paths = {
    camera: "M4 8h3l2-3h6l2 3h3v11H4z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z M5 11a7 7 0 0 0 14 0 M12 18v3",
    stop: "M7 7h10v10H7z",
    send: "M12 19V5 M6 11l6-6 6 6",
  };
  return html`<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
    stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d=${paths[name]} /></svg>`;
};

// The portion to take over: the agent's carbs, fat and protein with their kcal, and
// a slider that scales all of them alike ("it was 0.8× the portion"), since the agent gets the mix right more
// often than the amount. It snaps to 1×; the agent's carb range shows as a hint.
export const portionValues = (estimate, portion) => {
  const scale = value => (value == null ? null : Math.round(Number(value) * portion));
  const carbs = scale(estimate.carbs_g),
    fat = scale(estimate.fat_g),
    protein = scale(estimate.protein_g);
  return {
    carbs,
    fat,
    protein,
    kcal: fat == null || protein == null ? null : Math.round((4 * carbs + 9 * fat + 4 * protein) / 10) * 10,
  };
};

export function PortionPick({ estimate, portion, previous, onChange, children }) {
  const values = portionValues(estimate, portion);
  const ratio = grams => (estimate.carbs_g > 0 && grams != null ? grams / estimate.carbs_g : 1);
  const low = Math.min(0.5, Math.floor(ratio(estimate.carbs_low_g) * 20) / 20);
  const high = Math.max(1.5, Math.ceil(ratio(estimate.carbs_high_g) * 20) / 20);
  const at = value => (((value - low) / (high - low)) * 100).toFixed(1) + "%";
  const snap = value => (Math.abs(value - 1) <= 0.03 ? 1 : Math.round(value * 20) / 20);
  const factor = value => num(value, 2) + "×";
  const note = [
    portion === 1 ? t("chat.estimate") : t("chat.ofEstimate", { factor: factor(portion) }),
    estimate.carbs_low_g != null ? t("chat.carbRange", { low: estimate.carbs_low_g, high: estimate.carbs_high_g }) : "",
    previous != null && previous !== "" && Number(previous) !== values.carbs
      ? t("chat.before", { grams: num(previous, 1) })
      : "",
  ].filter(Boolean);
  return html`<div class="carb-pick">
    <div class="carb-pick-value"><strong>${values.carbs} g</strong><span class="carb-note">${note.join(" · ")}</span>${children}</div>
    <p class="portion-values">${[
      values.fat != null ? t("chat.fat", { grams: values.fat }) : "",
      values.protein != null ? t("chat.protein", { grams: values.protein }) : "",
      values.kcal != null ? values.kcal + " kcal" : "",
    ]
      .filter(Boolean)
      .join(" · ")}</p>
    <div class="carb-range">
      <input type="range" min=${low} max=${high} step="0.05" value=${portion} aria-label=${t("chat.portion")}
        style=${{ "--fill": at(portion) }} onInput=${event => onChange(snap(Number(event.currentTarget.value)))} />
      ${[
        [low, "start"],
        [1, "mid"],
        [high, "end"],
      ].map(
        ([value, align]) => html`<button type="button" class=${"carb-tick " + align}
        style=${align === "mid" ? { left: at(value) } : null} onClick=${() => onChange(value)}>
        ${align === "mid" ? html`<b>${factor(value)}</b>` : factor(value)}</button>`,
      )}
    </div>
  </div>`;
}

function EstimateDetails({ estimate }) {
  const extra = estimate.items.length + (estimate.lookups?.length || 0) + (estimate.sources?.length || 0);
  return html`
    ${
      estimate.dish &&
      html`<p class="chat-dish">${t("common.dish")}: <strong>${estimate.dish.name}</strong>
      ${estimate.dish.new && html` <span class="outlier-badge">${t("chat.new")}</span>`}
      ${estimate.dish.hint && html`<br /><small>${estimate.dish.hint}</small>`}</p>`
    }
    ${estimate.history_adjustment_g ? html`<p class="chat-note">${t("chat.historyAdjustment", { grams: (estimate.history_adjustment_g > 0 ? "+" : "−") + Math.abs(estimate.history_adjustment_g) })}</p>` : null}
    ${
      extra > 0 &&
      html`<details>
      <summary>${
        [
          estimate.items.length ? t("chat.items", { count: estimate.items.length }) : "",
          estimate.lookups?.length ? t("chat.lookups", { count: estimate.lookups.length }) : "",
        ]
          .filter(Boolean)
          .join(" · ") || t("chat.sources")
      }</summary>
      ${
        estimate.items.length > 0 &&
        html`<ul class="chat-items">${estimate.items.map(
          item => html`
        <li><span>${item.name}${item.amount && html` <small>${item.amount}</small>`}</span><b>${num(Math.round(item.carbs_g), 1)} g</b></li>`,
        )}</ul>`
      }
      ${estimate.lookups?.length > 0 && html`<ul class="chat-lookups">${estimate.lookups.map(line => html`<li>${line}</li>`)}</ul>`}
      ${
        estimate.sources?.length > 0 &&
        html`<p class="chat-note">${t("chat.sources")}: ${estimate.sources.map(
          (source, index) => html`${index ? ", " : ""}<a
        href=${source.url} target="_blank" rel="noopener noreferrer">${source.title || new URL(source.url).hostname}</a>`,
        )}</p>`
      }
    </details>`
    }`;
}

// A sent photo as the page loads it, or a data URL while the message is still on its way.
const photoSrc = (session, photo) =>
  typeof photo === "string" ? photo : "/api/agent/photo?session=" + encodeURIComponent(session) + "&n=" + photo;

function Bubbles({ conversation, estimate, busy, session }) {
  const lastAnswer = conversation.map(row => row.role).lastIndexOf("assistant");
  return html`<div class="chat-bubbles" aria-live="polite">
    ${!conversation.length && !busy && html`<p class="chat-empty">${t("chat.empty")}</p>`}
    ${conversation.map((row, index) =>
      row.role === "user"
        ? html`<div class=${"chat-turn me" + (row.pending ? " pending" : "")}>
          ${
            row.photos?.length > 0 &&
            html`<div class="chat-turn-photos">${row.photos.map(
              (photo, n) => html`
            <img key=${n} src=${photoSrc(session, photo)} alt=${t("chat.photo", { n: n + 1 })} />`,
            )}</div>`
          }
          ${row.text && html`<div class="bubble me">${row.text}</div>`}
        </div>`
        : index === lastAnswer
          ? html`<div class="bubble ai latest">
            <b>${row.carbs_g} g</b>${row.carbs_low_g != null && html`<span class="muted"> · ${row.carbs_low_g}–${row.carbs_high_g} g</span>`}
            ${row.reasoning && html`<p>${row.reasoning}</p>`}
            ${row.question && html`<p class="chat-question">${row.question}</p>`}
            ${estimate && html`<${EstimateDetails} estimate=${estimate} />`}
          </div>`
          : html`<div class="bubble ai earlier"><b>${row.carbs_g} g</b>${
              row.carbs_low_g != null && html`<span class="muted"> · ${row.carbs_low_g}–${row.carbs_high_g} g</span>`
            }</div>`,
    )}
    ${busy && html`<div class="chat-typing">${t("chat.estimating")}</div>`}
  </div>`;
}

// One chat per opening, the same wherever it opens (correcting a saved meal and the
// first estimate must not differ). With `sessionId` (an estimate already taken over) or `eventId` (a
// saved meal's card) the earlier estimate continues. `draftKey` keeps what is typed, picked and sent
// (web/ui/drafts.js) until it is taken over or thrown away, so a reload or a closed chat loses nothing;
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
  onApply,
  onClose,
}) {
  // Photos picked for the next message (data URLs); sent ones live in the conversation rows.
  const [photos, setPhotos] = useState([]);
  const [sentPhotos, setSentPhotos] = useState(0);
  const [session, setSession] = useState(null);
  const [estimate, setEstimate] = useState(null);
  const [conversation, setConversation] = useState([]);
  const [text, setText] = useState(initialText || "");
  // The message on its way: { id, text, photos }. Its answer is fetched until it arrives (sendTurn).
  const [job, setJob] = useState(null);
  const [loading, setLoading] = useState(true);
  const [recording, setRecording] = useState(null);
  const [voiceStatus, setVoiceStatus] = useState("");
  const [portion, setPortion] = useState(null);
  const [level, setLevel] = useState(1);
  const [fat, setFat] = useState(false);
  const [fast, setFast] = useState(false);
  const scroller = useRef(null);
  const field = useRef(null);
  const mounted = useRef(true);
  // The estimate as it was when the chat opened; a newer one is lost when the chat closes untaken.
  const opened = useRef({ session: null, rows: 0 });
  const busy = Boolean(job);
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
    node.style.height = Math.min(node.scrollHeight + 2, 140) + "px";
  }, [text]);

  const takeEstimate = (result, rows) => {
    setEstimate(result);
    setConversation(rows);
    setPortion(result.portion ?? 1);
    setLevel(Math.max(0, CERTAINTY_LEVELS.indexOf(result.certainty)));
    setFat(Boolean(result.fat_protein));
    setFast(Boolean(result.fast));
  };
  const takeTurn = data => {
    setSession(data.session_id);
    setSentPhotos(data.photos || 0);
    takeEstimate(data.estimate, data.conversation || []);
  };

  // A failed message goes back into the field, photos first.
  const giveBack = (sent, message) => {
    setJob(null);
    setText(current => (current.trim() ? current : sent.text));
    setPhotos(current => [...sent.photos, ...current].slice(0, perMessage));
    if (message) toast(message, true);
  };

  // The answer to a message is fetched until it is there: a phone that locks or switches apps loses
  // the open request, but the server keeps working and keeps the answer (agent.estimate_request).
  async function awaitTurn(sent, posted) {
    let state = posted;
    const giveUp = Date.now() + 15 * 60000;
    while (mounted.current) {
      if (state?.status === "done") {
        setJob(null);
        takeTurn(state.result);
        return;
      }
      if (state?.status === "error") {
        giveBack(sent, state.error);
        return;
      }
      if (state?.status === "unknown") {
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
        state = await api("/api/agent/job?id=" + encodeURIComponent(sent.id));
      } catch (_) {
        state = null; /* No connection right now: ask again. */
      }
    }
  }

  // Opening: an earlier estimate (the form's or the meal's) and what the draft kept, a message still on
  // its way included, so a second plate is told as a correction instead of starting over.
  useEffect(() => {
    let draft = null;
    (async () => {
      draft = draftKey ? await loadDraft(draftKey) : null;
      const continued = draft?.session || sessionId;
      if (continued || eventId) {
        try {
          const data = await api(
            "/api/agent/session?" +
              (continued ? "session_id=" + encodeURIComponent(continued) : "event_id=" + encodeURIComponent(eventId)),
          );
          const earlier = data.session;
          if (mounted.current && earlier?.can_continue) {
            takeTurn({
              session_id: earlier.session_id,
              photos: earlier.photos,
              estimate: earlier.estimate,
              conversation: earlier.conversation,
            });
            setText("");
            if (!draft?.session || draft.session === sessionId)
              opened.current = { session: earlier.session_id, rows: (earlier.conversation || []).length };
          }
        } catch (error) {
          toast(error.message, true);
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
      if (draft?.job) {
        setJob(draft.job);
        let state = null;
        try {
          state = await api("/api/agent/job?id=" + encodeURIComponent(draft.job.id));
        } catch (_) {
          /* Asked again below. */
        }
        awaitTurn(draft.job, state);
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
      });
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
  const live = useRef(null);
  live.current = recording;
  useEffect(() => () => live.current?.stop(true), []);
  useEffect(() => {
    const node = scroller.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [conversation.length, busy]);

  async function addPhotos(event) {
    const files = [...event.currentTarget.files].slice(0, Math.max(0, photoRoom));
    event.currentTarget.value = "";
    try {
      for (const file of files) {
        // One at a time, so each shows (and is kept in the draft) as soon as it is ready.
        const photo = await photoDataURL(file);
        setPhotos(current => [...current, photo].slice(0, perMessage));
      }
    } catch (error) {
      toast(error.message, true);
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
    const sent = { id: crypto.randomUUID(), text: words, photos: sending };
    setJob(sent);
    setText("");
    setPhotos([]);
    let state = null;
    try {
      state = await api("/api/agent/estimate", {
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
      if (!NO_ANSWER.has(error.code)) {
        giveBack(sent, error.message);
        return;
      }
    }
    awaitTurn(sent, state);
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
          const data = await api("/api/agent/transcribe", {
            method: "POST",
            timeout: null,
            body: JSON.stringify({ audio: await recordingToWav(blob), format: "wav" }),
          });
          setText(current => (current.trim() ? current.trim() + " " : "") + data.text);
          setVoiceStatus(data.text ? "" : t("chat.notUnderstood"));
          field.current?.focus();
        } catch (error) {
          setVoiceStatus("");
          toast(error.message || t("chat.recordingFailed"), true);
        }
      });
      setRecording(handle);
      setVoiceStatus(t("chat.recording"));
    } catch (_) {
      toast(t("chat.micDenied"), true);
    }
  }

  const picked = estimate && portion != null ? portionValues(estimate, portion) : null;
  function apply() {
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
  const onKey = event => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  };

  return html`<div class="meal-chat">
    <div class="section-head chat-head">
      <div class="chat-title"><h2 id="agent-dialog-title">${t("entry.food")}</h2><${GlucoseBadge} /></div>
      <button type="button" class="quiet chat-close" aria-label=${t("common.close")} onClick=${close}>×</button>
    </div>
    <div class="chat-body" ref=${scroller}>
      ${
        loading
          ? html`<p class="chat-typing">${t("common.loading")}</p>`
          : html`<${Bubbles} conversation=${job ? [...conversation, { role: "user", text: job.text, photos: job.photos, pending: true }] : conversation} estimate=${estimate} busy=${busy} session=${session} />`
      }
    </div>
    <div class="chat-foot">
      ${
        picked &&
        html`<div class="chat-pick">
        <${PortionPick} estimate=${estimate} portion=${portion} previous=${previousCarbs} onChange=${setPortion}>
          <span class="entry-chips">
            <${FactorChips} fast=${fast} onFast=${setFast} />
          </span>
        <//>
        <${CertaintySlider} level=${level} onChange=${setLevel} />
      </div>`
      }
      ${
        photos.length > 0 &&
        html`<div class="chat-photos" aria-label=${t("chat.nextPhotos")}>
        ${photos.map(
          (photo, index) => html`<figure key=${photo.slice(-24) + index}>
          <img src=${photo} alt=${t("chat.newPhoto", { n: index + 1 })} />
          <button type="button" class="quiet" aria-label=${t("chat.removePhoto", { n: index + 1 })}
            onClick=${() => setPhotos(photos.filter((_, other) => other !== index))}>×</button>
        </figure>`,
        )}
      </div>`
      }
      <div class="chat-input">
        ${
          photoRoom > 0 &&
          html`<label class="round-button" aria-label=${t("chat.addPhoto")} title=${t("chat.photoTitle")}>
          <${Icon} name="camera" /><input type="file" accept="image/*" multiple hidden onChange=${addPhotos} /></label>`
        }
        <textarea ref=${field} rows="1" maxlength="2000" placeholder=${placeholder} aria-label=${followUp ? t("chat.answerLabel") : t("card.description")}
          value=${text} onInput=${event => setText(event.currentTarget.value)} onKeyDown=${onKey}></textarea>
        ${
          estimate && ready
            ? html`<button type="button" class="round-button send" aria-label=${t("chat.send")} disabled=${busy} onClick=${send}><${Icon} name="send" /></button>`
            : voice &&
              html`<button type="button" class="round-button" aria-label=${recording ? t("chat.stopRecording") : t("chat.speak")}
              aria-pressed=${recording ? "true" : "false"} onClick=${toggleVoice}><${Icon} name=${recording ? "stop" : "mic"} /></button>`
        }
      </div>
      ${voiceStatus && html`<p class="hint chat-voice" role="status">${voiceStatus}</p>`}
      ${
        estimate && ready
          ? // Words or photos not sent yet: the big button sends them, so a tap on it cannot take the older
            // estimate over and close the chat without them (user request 2026-11-30).
            html`<button type="button" class="primary chat-apply" disabled=${busy} onClick=${send}>${t("chat.sendFollowUp")}</button>`
          : estimate
            ? html`<button type="button" class="primary chat-apply" disabled=${busy} onClick=${apply}>${t("chat.apply", { grams: picked?.carbs })}</button>`
            : html`<button type="button" class="primary chat-apply" disabled=${busy || loading} onClick=${send}>${busy ? t("chat.estimating") : t("chat.estimateButton")}</button>`
      }
    </div>
  </div>`;
}
