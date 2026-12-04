// Click test of the app shell in a real browser (CI: .github/workflows/tests.yml).
// Needs tests/e2e/server.py running (fake Nightscout + app on http://127.0.0.1:8765).
// Phone and desktop: navigation, "+" with each choice, a saved entry as a card, settings pages.
// Classes of the components' CSS Modules read <module>_<class> in the page (vite.config.ts), e.g. .day_history-meal.
import { type Browser, type BrowserContextOptions, chromium, devices, type Page } from "playwright";

const BASE = process.env.APP_URL || "http://127.0.0.1:8765";
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log((ok ? "ok   " : "FAIL ") + what);
  if (!ok) failures.push(what);
};

async function run(browser: Browser, name: string, options: BrowserContextOptions) {
  const context = await browser.newContext({ ...options, timezoneId: "Europe/Berlin", locale: "de-DE" });
  const page = await context.newPage();
  page.on("pageerror", error => check(false, `${name}: page error ${error.message}`));
  await page.goto(`${BASE}/?view=diary`);
  await page.waitForSelector(".appnav-item.active");
  await page.waitForSelector("#record-count:not(:empty)", { state: "attached" });
  const compact = name === "phone";

  check(await page.isVisible(".appnav"), `${name}: navigation visible`);

  if (!compact) await doseHelp(page, name);

  for (const choice of ["meal", "manual", "exercise", "basal"]) {
    await page.click("#nav-add");
    await page.waitForSelector("#add-dialog[open] .quick-add_choice");
    check((await page.$$(".quick-add_choice")).length === 4, `${name}: "+" offers 4 choices`);
    await page.click(`.quick-add_choice[data-choice=${choice}]`);
    check(
      !(await page.evaluate(() => (document.querySelector("#add-dialog") as HTMLDialogElement).open)),
      `${name}: choice ${choice} closes "+"`,
    );
    const kind = await page.inputValue("#entry-kind");
    check(
      kind === (choice === "exercise" || choice === "basal" ? choice : "meal"),
      `${name}: choice ${choice} sets kind ${kind}`,
    );
    if (compact) check(await page.isVisible("#entry-drawer"), `${name}: entry sheet open for ${choice}`);
    if (await page.evaluate(() => (document.querySelector("#agent-dialog") as HTMLDialogElement).open))
      await page.keyboard.press("Escape");
    if (compact) {
      await page.click("#entry-close");
      check(!(await page.isVisible("#entry-drawer")), `${name}: entry sheet closes`);
    }
  }

  if (compact) await entryDraft(page, name);

  // Heute (web/ui/today.tsx): the chart span switches; a hint in "Zu erledigen" opens its meal and folds away.
  await page.click("[data-nav=today]");
  await page.click("[data-overview-hours='6']");
  check(
    (await page.getAttribute("[data-overview-hours='6']", "aria-pressed")) === "true",
    `${name}: the chart shows 6 h`,
  );
  await page.click("[data-overview-hours='3']");
  check((await page.$$(".today_meal-today")).length > 0, `${name}: Heute lists today's meals`);
  // A long meal row must not widen the page (iPhone report 2026-11-18).
  await page.evaluate(() => {
    (document.querySelector(".today_meal-today span") as HTMLElement).textContent =
      "128 g · 11 IE · + 1 Snack · Abendessen lang";
  });
  check(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    `${name}: Heute fits the screen width`,
  );
  // A meal row unfolds to its single entries; each opens its card.
  const head = page.locator(".today_meal-today").first();
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
  check(await page.isVisible(".today_meal-today-entry >> nth=0"), `${name}: a meal of Heute unfolds to its entries`);
  await page.click(".today_meal-today-entry:not([disabled]) >> nth=0");
  await page.waitForSelector("#edit-dialog[open] .entry-card_entry-sheet");
  check(true, `${name}: an entry of a meal in Heute opens its card`);
  // An entry of the last 3 h opens its card from its chip, and a carb entry outside every meal has its own
  // row in today's meals (user report 2026-12-01: a 7 g snack after dinner could not be edited).
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !(document.querySelector("#edit-dialog") as HTMLDialogElement).open);
  await page.click("#day-overview-recent button.today_recent-chip >> nth=0");
  await page.waitForSelector("#edit-dialog[open] .entry-card_entry-sheet");
  check(true, `${name}: a chip of the last 3 h opens its card`);
  if (await page.evaluate(() => Boolean(document.querySelector(".loose-today")))) {
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !(document.querySelector("#edit-dialog") as HTMLDialogElement).open);
    await page.click(".loose-today >> nth=0");
    await page.waitForSelector("#edit-dialog[open] .entry-card_entry-sheet");
    check(true, `${name}: a carb entry outside every meal opens its card from today's meals`);
  }
  // Insulin on top of a meal of today: the card hands over to the manual entry at now.
  await page.click("#edit-dialog .entry-card_card-dose button");
  await page.waitForFunction(() => !(document.querySelector("#edit-dialog") as HTMLDialogElement).open);
  check(
    (await page.getAttribute("#entry-drawer", "data-quick")) === "manual",
    `${name}: "Jetzt spritzen" on a card opens the manual entry`,
  );
  if (compact) await page.click("#entry-close");
  check(!(await page.$("#inbox, #inbox-badge")), `${name}: no "Zu erledigen" list any more`);

  await page.click("[data-nav=history]");
  check(await page.isVisible(".review-panel"), `${name}: Verlauf shows the day`);
  await history(page, name);
  await page.click("#timeline .day_history-more-entries >> nth=0");
  const card = await page.$("#timeline .day_history-meal .edit-entry:visible");
  check(Boolean(card), `${name}: a saved entry has a card button`);
  if (card) {
    await card.click();
    await page.waitForSelector("#edit-dialog[open] .entry-card_entry-sheet");
    check(true, `${name}: entry card opens`);
    await page.keyboard.press("Escape");
  }
  await editMeal(page, name);
  await addFromHistory(page, name, compact);

  await page.click("[data-nav=analysis]");
  check(await page.isVisible("#analysis-view"), `${name}: Analyse opens`);
  await analysis(page, name);
  await page.click("[data-nav=settings]");
  check(await page.isVisible("#settings-view"), `${name}: Mehr opens settings`);
  if (compact) {
    check(await page.isVisible("#settings-index"), `${name}: settings list visible`);
    await page.click("[data-settings-open] >> text=Spritzhilfe");
    check(await page.isVisible("[name=dose_target_mgdl]"), `${name}: settings page Spritzhilfe`);
    check(await page.isVisible(".settings_settings-save"), `${name}: save button on a model page`);
    // "Gültig ab" and "Uhrzeit" sit side by side without overlapping (iPhone report 2026-11-26).
    check(
      await page.evaluate(() => {
        const [date, time] = ["effective_date", "effective_time"].map(field =>
          (document.querySelector(`[name=${field}]`) as HTMLElement).getBoundingClientRect(),
        );
        return date.right <= time.left && Math.abs(date.top - time.top) < 1 && Math.abs(date.height - time.height) < 1;
      }),
      `${name}: Gültig ab and Uhrzeit side by side`,
    );
    // "Abmelden" only on the list of pages (the test server has no login, so the form is unhidden here).
    await page.evaluate(() => (document.querySelector("#logout-form") as HTMLElement).removeAttribute("hidden"));
    check(!(await page.isVisible("#logout-form")), `${name}: no Abmelden on a settings page`);
    await page.click("#settings-back");
    check(await page.isVisible("#settings-index"), `${name}: back to the settings list`);
    check(await page.isVisible("#logout-form"), `${name}: Abmelden on the settings list`);
    // "Darstellung": dark holds over a reload, "System" removes the choice again.
    await page.click("[data-settings-open=theme]");
    await page.click(".theme_theme-switch button >> text=Dunkel");
    await page.reload();
    await page.waitForSelector(".appnav-item.active");
    check(
      (await page.evaluate(() => document.documentElement.dataset.theme)) === "dark",
      `${name}: dark theme kept after reload`,
    );
    await page.click("[data-nav=settings]");
    await page.click("[data-settings-open=theme]");
    await page.click(".theme_theme-switch button >> text=System");
    check(await page.evaluate(() => !document.documentElement.dataset.theme), `${name}: System follows the device`);
    await page.click("#settings-back");
  } else {
    check(await page.isVisible("[name=dose_target_mgdl]"), `${name}: all settings on one page`);
    await settings(page, name);
    await saving(page, name);
    await offline(page, name);
  }
  await reviewDay(page, name);
  await page.click("[data-nav=today]");
  const active = await page.$$eval(".appnav-item.active", items =>
    items.map(item => (item as HTMLElement).dataset.nav),
  );
  check(active.join() === "today", `${name}: Heute active`);
  await context.close();
}

// Dose help (web/ui/dose.tsx): carbs bring the slider with the expected value; moving it fills the insulin
// field, an own dose stops it following, and an emptied field hands the dose back.
async function doseHelp(page: Page, name: string) {
  const form = "#entry-form";
  await page.fill(`${form} [name=carbs]`, "60");
  await page.waitForSelector("#dose-result .dose_ds-range");
  check(await page.isVisible("#dose-result .dose_ds-pill"), `${name}: the slider shows where glucose lands`);
  const readout = () => page.$eval("#dose-result .dose_ds-dose strong", node => node.firstChild?.textContent);
  const max = await page.getAttribute("#dose-result .dose_ds-range", "max");
  await page.$eval(
    "#dose-result .dose_ds-range",
    (range, value) => {
      (range as HTMLInputElement).value = String(value);
      range.dispatchEvent(new Event("input", { bubbles: true }));
    },
    max,
  );
  await page.waitForFunction(
    value => (document.querySelector("#dose-result .dose_ds-range") as HTMLInputElement).value === value,
    max,
  );
  const units = await page.inputValue(`${form} [name=insulin]`);
  check(
    units !== "" && ((await readout()) ?? "").replace(",", ".") === max,
    `${name}: moving the slider fills the insulin field`,
  );
  // "0" beside the slider: no insulin with one tap, a second tap goes back to the recommendation.
  await page.click("#dose-result .dose_ds-zero");
  check(
    (await readout()) === "0" &&
      (await page.inputValue(`${form} [name=insulin]`)) === "0" &&
      (await page.getAttribute("#dose-result .dose_ds-zero", "aria-pressed")) === "true",
    `${name}: "0" chooses no insulin`,
  );
  // Before today's basal is given it rides along on the button ("… + Basal 17 IE"), depending on the hour.
  const label = ((await page.textContent("#entry-submit")) ?? "").replace(/ \+ Basal [\d,]+ IE/, "");
  check(label.includes("speichern") && !label.includes("IE"), `${name}: "0" saves without insulin (${label})`);
  await page.click("#dose-result .dose_ds-zero");
  check(
    (await page.getAttribute("#dose-result .dose_ds-zero", "aria-pressed")) === "false" &&
      (await page.inputValue(`${form} [name=insulin]`)) !== "0",
    `${name}: a second tap on "0" goes back`,
  );
  await page.fill(`${form} [name=insulin]`, "0.5");
  check(
    (await readout()) === "0,5" && (await page.inputValue(`${form} [name=insulin]`)) === "0.5",
    `${name}: an own dose shows on the slider`,
  );
  await page.fill(`${form} [name=insulin]`, "");
  await page.fill(`${form} [name=carbs]`, "");
  await page.waitForFunction(
    () => !document.querySelector("#dose-result .dose_dose-heading")?.textContent?.includes("Empfehlung"),
  );
  check(true, `${name}: no carbs, no meal recommendation`);
}

// The entry form (web/ui/entry.tsx) saves a meal with its dose and takes it back, and saves basal.
async function saving(page: Page, name: string) {
  await page.click("[data-nav=today]");
  await page.click("[data-entry-mode=meal]");
  await page.fill("#entry-form [name=carbs]", "20");
  await page.fill("#entry-form [name=insulin]", "1");
  check(
    ((await page.textContent("#entry-submit")) ?? "").includes("20 g + 1 IE"),
    `${name}: the button names what it saves`,
  );
  await page.click("#entry-submit");
  await toastSays(page, "20 g + 1 IE gespeichert");
  check((await page.inputValue("#entry-form [name=carbs]")) === "", `${name}: a saved entry empties the form`);
  await page.click("#toast .toast-action");
  await toastSays(page, "Eintrag aus Nightscout entfernt");
  await page.waitForFunction(
    () => (document.querySelector("#entry-form [name=carbs]") as HTMLInputElement).value === "20",
  );
  check(
    (await page.inputValue("#entry-form [name=insulin]")) === "1",
    `${name}: undo puts the entry back into the form`,
  );
  await page.fill("#entry-form [name=carbs]", "");
  await page.fill("#entry-form [name=insulin]", "");
  await page.click("[data-entry-mode=basal]");
  check(
    Number(await page.inputValue("#entry-form [name=basal_units]")) > 0,
    `${name}: basal starts with the usual dose`,
  );
  await page.fill("#entry-form [name=basal_units]", "2.5");
  await page.click("#entry-submit");
  await toastSays(page, "Basal 2,5 IE");
  await page.click("#toast .toast-action");
  await toastSays(page, "Basal entfernt");
  check(true, `${name}: basal is saved and taken back`);
  await page.click("[data-entry-mode=exercise]");
  check(
    (await page.getAttribute("#entry-sport-effect-field [data-sport-effect=standard]", "aria-pressed")) === "true",
    `${name}: sport starts with its kind's effect`,
  );
  await page.click("#entry-sport-effect-field [data-sport-effect=own]");
  check(
    await page.isVisible("#entry-sport-effect-field [name=sport_effect_mgdl]"),
    `${name}: sport takes an own effect like its card`,
  );
  // The iPhone's number pad has no minus key: the sign button gives one (user report 2026-12-04).
  await page.click("#entry-sport-effect-field [data-sport-sign]");
  await page.waitForSelector("#entry-sport-effect-field [name=sport_effect_mgdl]:focus");
  await page.keyboard.type("40");
  check(
    (await page.inputValue("#entry-sport-effect-field [name=sport_effect_mgdl]")) === "-40",
    `${name}: the sign button makes the own effect negative`,
  );
  await page.click("#entry-sport-effect-field [data-sport-sign]");
  check(
    (await page.inputValue("#entry-sport-effect-field [name=sport_effect_mgdl]")) === "40",
    `${name}: the sign button flips it back`,
  );
  await page.click("#entry-sport-effect-field [data-sport-effect=standard]");
  await page.click("[data-entry-mode=meal]");
}

// An unfinished entry comes back after a reload, and closing it asks first (user report 2026-11-28).
async function entryDraft(page: Page, name: string) {
  await page.click("#nav-add");
  await page.waitForSelector("#add-dialog[open] .quick-add_choice");
  await page.click(".quick-add_choice[data-choice=manual]");
  await page.fill("#entry-form [name=carbs]", "42");
  await page.reload();
  await page.waitForFunction(() => document.body.classList.contains("entry-open"));
  check((await page.inputValue("#entry-form [name=carbs]")) === "42", `${name}: an unfinished entry survives a reload`);
  let asked = "";
  page.once("dialog", dialog => {
    asked = dialog.message();
    dialog.dismiss();
  });
  await page.click("#entry-close");
  check(
    asked.includes("Daten gehen verloren") && (await page.isVisible("#entry-drawer")),
    `${name}: closing an unfinished entry asks first`,
  );
  page.once("dialog", dialog => dialog.accept());
  await page.click("#entry-close");
  check(
    !(await page.isVisible("#entry-drawer")) && (await page.inputValue("#entry-form [name=carbs]")) === "",
    `${name}: confirming throws the entry away`,
  );
  await page.reload();
  await page.waitForSelector(".appnav-item.active");
  await page.waitForSelector("#record-count:not(:empty)", { state: "attached" });
  check(
    !(await page.evaluate(() => document.body.classList.contains("entry-open"))),
    `${name}: a thrown-away entry stays gone`,
  );
}

// Without network (web/ui/unsent.tsx): the page says so, an entry whose save got no answer stays on the
// device, and sending it once the server answers again stores it once.
async function offline(page: Page, name: string) {
  await page.click("[data-nav=today]");
  await page.click("[data-entry-mode=meal]");
  await page.fill("#entry-form [name=carbs]", "15");
  await page.fill("#entry-form [name=insulin]", "1.5");
  await page.context().setOffline(true);
  await page.click("#entry-submit");
  await toastSays(page, "bleibt auf dem Gerät");
  check(await page.isVisible("#offline-banner"), `${name}: offline banner shown`);
  check(
    ((await page.textContent("#unsent-host .unsent_unsent")) ?? "").includes("15 g · 1,5 IE"),
    `${name}: the unsent entry is listed`,
  );
  await page.context().setOffline(false);
  await page.click("#unsent-host .banner-action >> text=Senden");
  await toastSays(page, "Eintrag gespeichert");
  check(!(await page.$("#unsent-host .unsent_unsent")), `${name}: a sent entry leaves the list`);
  await page.waitForFunction(() => (document.querySelector("#offline-banner") as HTMLElement).hidden);
  check(true, `${name}: the banner goes once the server answers`);
  // The form still holds it; saving it again finds the same event id and stores nothing twice.
  await page.fill("#entry-form [name=carbs]", "");
  await page.fill("#entry-form [name=insulin]", "");
}

// The meal card (web/ui/entry-card.tsx) saves through the server (/api/entry/edit), which checks it.
async function editMeal(page: Page, name: string) {
  const more = page.locator("#timeline .day_history-more-entries").first();
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
  const card = page.locator("#timeline .day_history-meal .edit-entry").first();
  await card.click();
  await page.waitForSelector("#edit-dialog[open] .entry-card_entry-sheet");
  const carbs = page.locator("#edit-dialog [aria-label='Kohlenhydrate in g']");
  const before = await carbs.inputValue();
  await carbs.fill("0");
  await page.fill("#edit-dialog [aria-label='Insulin in IE']", "0");
  await page.click("#edit-dialog .entry-card_card-foot .primary");
  await toastSays(page, "Bitte Kohlenhydrate, Insulin oder beides eintragen.");
  check(
    await page.evaluate(() => (document.querySelector("#edit-dialog") as HTMLDialogElement).open),
    `${name}: the server refuses an empty meal on the card`,
  );
  // Changes not saved yet: closing asks first, and saying no keeps the card.
  let asked = "";
  page.once("dialog", dialog => {
    asked = dialog.message();
    dialog.dismiss();
  });
  await page.click("#edit-dialog .entry-card_card-head .quiet");
  check(
    asked.startsWith("Daten gehen verloren") &&
      (await page.evaluate(() => (document.querySelector("#edit-dialog") as HTMLDialogElement).open)),
    `${name}: closing a changed card asks first`,
  );
  await carbs.fill(String(Number(before) + 5));
  await page.fill("#edit-dialog [aria-label='Insulin in IE']", "2");
  await page.click("#edit-dialog .entry-card_card-foot .primary");
  await toastSays(page, "Änderung in Nightscout gespeichert");
  check(
    !(await page.evaluate(() => (document.querySelector("#edit-dialog") as HTMLDialogElement).open)),
    `${name}: a changed meal is saved from its card`,
  );
}

const toastSays = (page: Page, text: string) =>
  page.waitForFunction(wanted => document.querySelector("#toast")?.textContent?.includes(wanted), text);

// The red dot on "Verlauf": a finished day with unchecked entries shows it, a tap
// on "Verlauf" opens that day and "Tag als geprüft markieren" checks its meals at once.
async function reviewDay(page: Page, name: string) {
  await page.click("[data-nav=today]");
  await page.waitForSelector(".appnav-item[data-nav=history].has-pending");
  check(true, `${name}: a red dot on Verlauf marks unchecked days`);
  await page.click("[data-nav=history]");
  await page.waitForSelector("#check-day");
  const day = await page.$eval(
    ".day_week-panel.is-current .day_week-day[aria-current=date]",
    el => (el as HTMLElement).dataset.day,
  );
  check(
    (day ?? "") < (await page.evaluate(() => new Date().toLocaleDateString("sv-SE"))),
    `${name}: Verlauf opens an unchecked earlier day`,
  );
  check(!(await page.$("#timeline .entry-check")), `${name}: entries outside the meals need no check`);
  await page.click("#check-day");
  await page.waitForSelector("#review-summary.day_is-ok");
  check(!(await page.$("#check-day")), `${name}: "Tag als geprüft markieren" checks the whole day`);
}

// Verlauf (web/ui/day.tsx): the week strip picks a day with a task and one with sport, whose card shows
// where its effect lands; "Passt" checks a meal.
// A sideways swipe over the week strip: the row scrolls and snaps; dx > 0 goes back a week.
async function swipeWeek(page: Page, dx: number) {
  const before = await page.textContent(".day_week-head span");
  await page.$eval(
    ".day_week-track",
    (track, dx) => track.scrollTo({ left: track.scrollLeft - Math.sign(dx) * track.clientWidth }),
    dx,
  );
  await page.waitForFunction(text => document.querySelector(".day_week-head span")?.textContent !== text, before);
  await page.waitForFunction(() => {
    const track = document.querySelector(".day_week-track") as HTMLElement;
    return Math.abs(track.scrollLeft - track.clientWidth) < 2;
  });
}

async function history(page: Page, name: string) {
  await page.waitForSelector(".day_week-panel.is-current .day_week-day");
  const shown = await page.getAttribute(".day_week-day[aria-current=date]", "data-day");
  await swipeWeek(page, 120);
  check(
    !(await page.$(`.day_week-panel.is-current .day_week-day[data-day="${shown}"]`)),
    `${name}: a swipe to the right shows the week before`,
  );
  await swipeWeek(page, -120);
  check(
    !!(await page.$(`.day_week-panel.is-current .day_week-day[data-day="${shown}"]`)),
    `${name}: a swipe to the left comes back`,
  );
  // The fake data has a sport session yesterday and a sensor gap two days ago (days in Berlin, like the app).
  // Verlauf may open an earlier unchecked day (the red dot), and either day can lie in another week than the
  // one shown (on a Monday or Tuesday), so each is picked from its own week.
  const daysAgo = (days: number) =>
    page.evaluate(days => {
      const date = new Date(`${new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" })}T12:00:00Z`);
      date.setUTCDate(date.getUTCDate() - days);
      return date.toISOString().slice(0, 10);
    }, days);
  const pickDay = async (day: string) => {
    const button = `.day_week-panel.is-current .day_week-day[data-day="${day}"]`;
    // A week still loading shows empty placeholders without days.
    while (
      !((await page.waitForSelector(".day_week-panel.is-current .day_week-day[data-day]")) && (await page.$(button)))
    ) {
      const first = await page.getAttribute(".day_week-panel.is-current .day_week-day >> nth=0", "data-day");
      await page.click(day < (first ?? "") ? ".week-prev" : ".week-next");
      await page.waitForFunction(
        before =>
          (document.querySelector(".day_week-panel.is-current .day_week-day") as HTMLElement | null)?.dataset.day !==
          before,
        first,
      );
    }
    await page.click(button);
    await page.waitForSelector(`.day_week-panel.is-current .day_week-day[data-day="${day}"][aria-current=date]`);
  };
  const gapDay = await daysAgo(2);
  await pickDay(gapDay);
  check(
    (await page.getAttribute(`.day_week-panel.is-current .day_week-day[data-day="${gapDay}"]`, "data-state")) ===
      "open",
    `${name}: the day with the sensor gap has an open task`,
  );
  await page.waitForSelector(".day_history-tasks a");
  check(true, `${name}: a day with an open task lists it`);
  await pickDay(await daysAgo(1));
  await page.waitForSelector("#timeline .day_history-sport");
  await page.click("#timeline .day_history-sport");
  await page.waitForSelector("#edit-dialog[open] .sport_sport-shares li");
  check(true, `${name}: a sport session shows where its effect lands`);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !(document.querySelector("#edit-dialog") as HTMLDialogElement).open);
  // A finger-stick reading's delete button sits on the reading's line (bug 2026-11-29: it wrapped below the time).
  const fingerRow = page.locator("#timeline .day_history-entry-row.day_with-action").first();
  if (!(await fingerRow.isVisible()))
    await page.locator("#timeline .day_history-meal:has(.day_with-action) .day_history-more-entries").first().click();
  const [rowTime, rowButton] = await Promise.all([
    fingerRow.locator("time").boundingBox(),
    fingerRow.locator(".delete-treatment").boundingBox(),
  ]);
  check(
    rowButton != null &&
      rowTime != null &&
      rowButton.y < rowTime.y + rowTime.height &&
      rowTime.y < rowButton.y + rowButton.height,
    `${name}: a finger reading's delete button sits on its line`,
  );
  const check0 = page.locator("#timeline .day_window-check").first();
  const was = await check0.getAttribute("aria-pressed");
  await check0.click();
  await page.waitForFunction(
    before => document.querySelector("#timeline .day_window-check")?.getAttribute("aria-pressed") !== before,
    was,
  );
  await page.locator("#timeline .day_window-check").first().click();
  await page.waitForFunction(
    before => document.querySelector("#timeline .day_window-check")?.getAttribute("aria-pressed") === before,
    was,
  );
  check(true, `${name}: "Passt" checks a meal and takes it back`);
  check(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    `${name}: Verlauf fits the screen width`,
  );
}

// The innermost elements reaching past the screen's right edge (a wider page makes a phone zoom out).
function widerThanScreen(page: Page) {
  return page.evaluate(() => {
    const limit = Math.min(screen.width, document.documentElement.clientWidth) + 1;
    return [...document.querySelectorAll("body *")]
      .filter(el => {
        const box = el.getBoundingClientRect();
        // The week row scrolls sideways on purpose; its neighbour weeks lie off screen.
        return (
          box.width &&
          box.right > limit &&
          !el.closest(".day_week-track") &&
          ![...el.children].some(child => child.getBoundingClientRect().right > limit)
        );
      })
      .slice(0, 8)
      .map(
        el =>
          el.tagName +
          "." +
          [...el.classList].join(".") +
          " " +
          Math.round(el.getBoundingClientRect().right) +
          " " +
          (el.textContent || "").trim().slice(0, 40),
      );
  });
}

// Clicks a nav item; on a miss it prints what covers it, since CI fonts differ from a dev machine.
async function clickNav(page: Page, nav: string) {
  try {
    await page.click(`[data-nav=${nav}]`, { timeout: 10000 });
  } catch (error) {
    console.log(
      "covered nav",
      await page.evaluate(nav => {
        const link = document.querySelector(`[data-nav=${nav}]`) as HTMLElement,
          box = link.getBoundingClientRect();
        const chain = [];
        for (
          let el = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
          el;
          el = el.parentElement
        )
          chain.push(
            el.tagName +
              "." +
              [...el.classList].join(".") +
              "#" +
              el.id +
              " " +
              getComputedStyle(el).position +
              "/" +
              getComputedStyle(el).zIndex,
          );
        return JSON.stringify({
          box,
          vw: innerWidth,
          vh: innerHeight,
          sw: document.documentElement.scrollWidth,
          sy: scrollY,
          body: document.body.className,
          dialogs: [...document.querySelectorAll("dialog")].map(d => `${d.id}:${d.open}`),
          chain,
        });
      }, nav),
    );
    throw error;
  }
}

// Verlauf's day (web/ui/day.tsx): no day chart, effects or night any more, a meal excluded and counted again,
// and the window editor: dragging, nudging, saving and going back to the standard window.
async function review(page: Page, name: string) {
  await page.waitForSelector("#timeline .day_history-meal");
  check(
    !(await page.$(".history-more, #review-chart, #effects-card, #night-card")),
    `${name}: Verlauf has no day chart, effects or night`,
  );
  const more = page.locator("#timeline .day_history-meal:has(.lib_exclude-meal) .day_history-more-entries").first();
  if (!(await more.count())) {
    const all = page.locator("#timeline .day_history-more-entries");
    for (let i = 0; i < (await all.count()); i++)
      if ((await all.nth(i).getAttribute("aria-expanded")) !== "true") await all.nth(i).click();
  } else if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
  const exclude = "#timeline .lib_exclude-meal";
  const before = await page.$eval(exclude, button => button.getAttribute("aria-pressed"));
  await page.click(`${exclude} >> nth=0`);
  await page.waitForFunction(
    was => document.querySelector("#timeline .lib_exclude-meal")?.getAttribute("aria-pressed") !== was,
    before,
  );
  await page.click(`${exclude} >> nth=0`);
  await page.waitForFunction(
    was => document.querySelector("#timeline .lib_exclude-meal")?.getAttribute("aria-pressed") === was,
    before,
  );
  check(true, `${name}: a meal in the day is excluded and counted again`);

  await page.waitForSelector("#timeline [data-meal-id] svg");
  check(true, `${name}: a meal shows its curve`);
  await page.click("#timeline .open-window-editor >> nth=0");
  await page.waitForSelector("#window-dialog[open] #window-chart svg");
  const endTime = () =>
    page.$eval("#window-summary .day_window-facts div:nth-child(2) strong", node => node.textContent);
  const end = await endTime();
  const box = await page
    .locator("#window-chart .charts_window-handle[data-handle=end] .charts_handle-line")
    .boundingBox();
  if (!box) throw new Error("the end handle has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 40, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  check((await endTime()) !== end, `${name}: dragging moves the window end`);
  await page.click("[data-window-handle=start]");
  await page.click("[data-nudge='5']");
  await page.waitForSelector("#window-summary .day_window-state b");
  check(
    (await page.getAttribute("[data-window-handle=start]", "aria-pressed")) === "true",
    `${name}: the start handle is selected`,
  );
  await page.click("#save-window");
  await toastSays(page, "Zeitraum gespeichert");
  await page.waitForSelector("#window-dialog", { state: "detached" });
  await page.waitForSelector("#timeline .day_day-meal-window:has-text('manuell')");
  check(true, `${name}: a saved window shows as manual`);
  await page.click("#timeline .open-window-editor >> nth=0");
  await page.waitForSelector("#window-dialog[open] #window-chart svg");
  await page.click("#default-window");
  await page.click("#save-window");
  await toastSays(page, "Standardzeitraum wiederhergestellt");
  await page.waitForFunction(
    () => !document.querySelector("#timeline .day_day-meal-window")?.textContent?.includes("manuell"),
  );
  check(true, `${name}: the standard window comes back`);
  await page.waitForSelector("#timeline .day_history-meal .day_window-check[aria-pressed=true]");
  check(true, `${name}: a window saved in the editor counts as checked`);
}

// Analyse (web/ui/analysis.tsx): Werte with the summary and every calculation, exclusion and day type,
// another period, Automatik and Gerichte, and a calculation opening its day (then reviewed there).
async function analysis(page: Page, name: string) {
  await page.waitForSelector("#calculations .open-meal-day");
  check(
    (await page.$$("#summary .analysis_miss-row")).length === 3,
    `${name}: Werte shows the miss of three meal kinds`,
  );
  // Read only since 2026-11-26: exclusion, day type and loading from Nightscout are gone from Werte.
  check(
    !(await page.$("#calculations .lib_exclude-meal, #calculations select.day-type, #sync-range")),
    `${name}: Werte is read only and loads by itself`,
  );
  await page.selectOption("#summary-days", "7");
  await page.waitForFunction(
    () => (document.querySelector("#summary-days") as HTMLSelectElement | null)?.value === "7",
  );
  await page.waitForSelector("#calculations .open-meal-day");
  check(true, `${name}: another period loads`);
  for (const section of ["sport", "basal", "meals"]) {
    await page.click(`#werte-sections [data-section=${section}]`);
    await page.waitForSelector(
      section === "meals"
        ? "#calculations"
        : section === "sport"
          ? "#analysis-werte .analysis_werte-card"
          : "#basal-drift",
    );
  }
  check(true, `${name}: Werte switches between meals, sport and basal`);
  const tight = await widerThanScreen(page);
  check(!tight.length, `${name}: Werte fits the screen ${tight.join(" | ")}`);
  await page.click("[data-analysis-tab=automatik]");
  await page.waitForSelector("#automatik-explain .analysis_automatik-chips");
  check(page.url().includes("tab=automatik"), `${name}: Automatik tab in the URL`);
  await page.click("[data-analysis-tab=gerichte]");
  await page.waitForSelector("#dishes-list .hint, #dishes-list .analysis_dish-item");
  check(true, `${name}: Gerichte lists the dishes`);
  await page.click("[data-analysis-tab=werte]");
  await page.waitForSelector("#calculations .open-meal-day");
  await page.click("#calculations .open-meal-day:not(.analysis_is-muted) >> nth=0");
  await page.waitForSelector("#timeline .day_history-meal");
  check(await page.isVisible("#diary-view"), `${name}: a calculation opens its day`);
  await review(page, name);
  const wide = await widerThanScreen(page);
  check(!wide.length, `${name}: the day review fits the screen ${wide.join(" | ")}`);
  await clickNav(page, "analysis");
  await page.waitForSelector("#calculations .open-meal-day");
}

// Settings (web/ui/settings.tsx): the model form saves and keeps the value, places can be created,
// renamed and deleted, a notification kind switches.
async function settings(page: Page, name: string) {
  // A save reloads the settings and draws the form anew with a new version; the next step waits for that,
  // or a value typed meanwhile is reset by the redrawn form (flaky timeout 2026-11-26).
  const saveSettings = async () => {
    const version = await page.textContent("#settings-version");
    await page.click("#settings-form button[type=submit]");
    await page.waitForFunction(before => document.querySelector("#settings-version")?.textContent !== before, version);
  };
  const target = await page.inputValue("[name=dose_target_mgdl]");
  await page.fill("[name=dose_target_mgdl]", "105");
  await saveSettings();
  check((await page.inputValue("[name=dose_target_mgdl]")) === "105", `${name}: a saved setting stays`);
  await page.fill("[name=dose_target_mgdl]", target);
  await saveSettings();
  check((await page.inputValue("[name=dose_target_mgdl]")) === target, `${name}: a setting saved back stays`);
  await page.fill("#place-new input[name=name]", "Testort");
  await page.click("#place-new button[type=submit]");
  await page.waitForSelector(".settings_place-item .settings_place-name");
  check(
    (await page.inputValue(".settings_place-item .settings_place-name")) === "Testort",
    `${name}: a place is created`,
  );
  await page.fill(".settings_place-item .settings_place-name", "Testort 2");
  await page.press(".settings_place-item .settings_place-name", "Enter");
  await page.locator(".settings_place-item .settings_place-name").blur();
  await page.waitForFunction(() =>
    document.querySelector(".settings_place-item .hint")?.textContent?.includes("Eintr"),
  );
  page.once("dialog", dialog => dialog.accept());
  await page.click(".settings_place-item .delete-treatment");
  await page.waitForFunction(() => !document.querySelector(".settings_place-item"));
  check(true, `${name}: a place is deleted`);
  const toggle = ".notify-toggle[data-kind=check]";
  await page.waitForSelector(`${toggle}:not([disabled])`);
  const was = await page.isChecked(toggle);
  await page.click(toggle);
  await page.waitForFunction(before => {
    const input = document.querySelector(".notify-toggle[data-kind=check]") as HTMLInputElement;
    return input.checked !== before && !input.disabled;
  }, was);
  await page.click(toggle);
  await page.waitForFunction(
    before => (document.querySelector(".notify-toggle[data-kind=check]") as HTMLInputElement).checked === before,
    was,
  );
  check(true, `${name}: a notification kind switches`);
  const pause = ".notify-pause-input[data-kind=high]";
  check((await page.inputValue(pause)) === "30", `${name}: high warning pause defaults to 30 min`);
  await page.fill(pause, "40");
  await page.press(pause, "Enter");
  await page.locator(pause).blur();
  await page.waitForFunction(selector => !(document.querySelector(selector) as HTMLInputElement).disabled, pause);
  await page.reload();
  await page.waitForSelector(`${pause}:not([disabled])`);
  check((await page.inputValue(pause)) === "40", `${name}: high warning pause is saved`);
  await page.fill(pause, "30");
  await page.locator(pause).blur();
  await page.waitForFunction(selector => !(document.querySelector(selector) as HTMLInputElement).disabled, pause);
}

// "+" from Verlauf (bug 2026-11-24): the entry sheet shows there as well, and Verlauf stays the tab.
async function addFromHistory(page: Page, name: string, compact: boolean) {
  for (const choice of ["meal", "manual"]) {
    await page.click("#nav-add");
    await page.waitForSelector("#add-dialog[open] .quick-add_choice");
    await page.click(`.quick-add_choice[data-choice=${choice}]`);
    if (await page.evaluate(() => (document.querySelector("#agent-dialog") as HTMLDialogElement).open))
      await page.keyboard.press("Escape");
    check(await page.isVisible("#entry-drawer"), `${name}: entry form visible after "+" ${choice} from Verlauf`);
    check(
      await page.isVisible("#entry-form-host input[name=carbs]"),
      `${name}: entry fields visible from Verlauf (${choice})`,
    );
    if (compact) {
      await page.click("#entry-close");
      check(!(await page.isVisible("#entry-drawer")), `${name}: entry sheet from Verlauf closes`);
      check(await page.isVisible(".review-panel"), `${name}: Verlauf still shown after closing the entry`);
    }
  }
}

// English (i18n 2026-11-26): an English browser gets the English page; the switch in the settings
// overrides the browser and "Automatisch" follows it again.
async function english(browser: Browser) {
  const context = await browser.newContext({
    viewport: { width: 1360, height: 900 },
    timezoneId: "Europe/Berlin",
    locale: "en-GB",
  });
  const page = await context.newPage();
  page.on("pageerror", error => check(false, `english: page error ${error.message}`));
  await page.goto(`${BASE}/login`);
  check((await page.textContent("h1")) === "Log in", "english: login page in English");
  await page.goto(`${BASE}/?view=settings`);
  await page.waitForSelector("#language-select");
  check((await page.evaluate(() => document.documentElement.lang)) === "en", "english: page language en");
  check((await page.textContent("[data-nav=today] span")) === "Today", "english: navigation in English");
  check(
    (await page.textContent(".settings_settings-save button[type=submit]")) === "Save settings",
    "english: settings in English",
  );
  check(
    !((await page.textContent("body")) ?? "").includes("Einstellungen speichern"),
    "english: no German settings text",
  );
  await Promise.all([page.waitForNavigation(), page.selectOption("#language-select", "de")]);
  await page.waitForSelector("#language-select");
  check(
    (await page.textContent("[data-nav=today] span")) === "Heute",
    "english: switch to Deutsch overrides the browser",
  );
  await Promise.all([page.waitForNavigation(), page.selectOption("#language-select", "")]);
  await page.waitForSelector("#language-select");
  check((await page.textContent("[data-nav=today] span")) === "Today", "english: automatic follows the browser again");
  await page.goto(`${BASE}/?view=diary`);
  await page.waitForSelector("#record-count:not(:empty)", { state: "attached" });
  await page.click("#nav-add");
  await page.waitForSelector("#add-dialog[open] .quick-add_choice");
  check((await page.textContent("#add-dialog h2")) === "Add entry", 'english: "+" in English');
  await context.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    await run(browser, "phone", devices["iPhone 13"]);
    await run(browser, "desktop", { viewport: { width: 1360, height: 900 } });
    await english(browser);
  } finally {
    await browser.close();
  }
  if (failures.length) {
    console.log(`${failures.length} failed`);
    process.exit(1);
  }
  console.log("all passed");
})();
