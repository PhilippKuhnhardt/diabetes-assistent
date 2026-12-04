// The click tests: the few journeys the app must never break, in a real browser (playwright.config.ts).
// Everything else is tested faster below the page: the rules in Rust (core/), the API in Python (tests/),
// the page's own logic in Vitest (web/**/*.test.ts), the look with tests/e2e/screens.ts.
//
// Every step waits for what it expects (`expect(locator)` retries until the page shows it): a one-off read
// right after a click raced the page's own requests and made the old click test flaky (CI 2026-11/12).
// Classes of the components' CSS Modules read <module>_<class> in the page (vite.config.ts), e.g. .day_history-meal.
import { expect, type Page, test } from "@playwright/test";

let pageErrors: string[] = [];
test.beforeEach(({ page }) => {
  pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
});
test.afterEach(() => expect(pageErrors, "errors in the page").toEqual([]));

async function open(page: Page, view = "today") {
  await page.goto(`/?view=${view}`);
  await expect(page.locator(".appnav-item.active")).toBeVisible();
}

const toast = (page: Page) => page.locator("#toast");

/** "+" with one of its choices; the manual entry is the form with the dose help. */
async function addEntry(page: Page, choice: "meal" | "manual" | "exercise" | "basal") {
  await page.click("#nav-add");
  await expect(page.locator("#add-dialog[open] .quick-add_choice")).toHaveCount(4);
  await page.click(`.quick-add_choice[data-choice=${choice}]`);
  await expect(page.locator("#entry-drawer")).toBeVisible();
}

const fitsTheScreen = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("every tab opens and fits the screen @phone @desktop", async ({ page }) => {
  await open(page);
  const tabs: [string, string][] = [
    ["today", ".today_meal-today"],
    ["history", "#timeline .day_history-meal"],
    ["analysis", "#calculations .open-meal-day"],
    ["settings", "#settings-view"],
  ];
  for (const [nav, content] of tabs) {
    await page.click(`[data-nav=${nav}]`);
    await expect(page.locator(".appnav-item.active")).toHaveAttribute("data-nav", nav);
    await expect(page.locator(content).first()).toBeVisible();
    // A wider page makes the phone zoom out (iPhone reports 2026-11-18 and 2026-11-23).
    await expect.poll(() => fitsTheScreen(page), `${nav} fits the screen width`).toBe(true);
  }
});

test("a meal is entered with the dose help, saved and taken back @phone", async ({ page }) => {
  await open(page);
  await addEntry(page, "manual");
  const form = page.locator("#entry-form");
  await form.locator("[name=carbs]").fill("60");
  // The slider shows where glucose lands and fills the insulin field with its recommendation.
  await expect(page.locator("#dose-result .dose_ds-range")).toBeVisible();
  await expect(page.locator("#dose-result .dose_ds-pill")).toBeVisible();
  await expect(form.locator("[name=insulin]")).toHaveValue(/^\d/);
  // An own dose replaces it, and the button names what it saves (with today's basal before it is given).
  await form.locator("[name=insulin]").fill("1");
  await expect(page.locator("#dose-result .dose_ds-dose strong")).toHaveText(/^1\s*IE$/);
  await expect(page.locator("#entry-submit")).toContainText("60 g + 1 IE");
  await page.click("#entry-submit");
  // Before breakfast ends, today's basal rides along ("60 g + 1 IE + Basal 17 IE gespeichert").
  await expect(toast(page)).toContainText(/60 g \+ 1 IE.* gespeichert/);
  await expect(form.locator("[name=carbs]")).toHaveValue("");
  // Undo removes it from Nightscout and puts it back into the form.
  await toast(page).locator(".toast-action").click();
  await expect(toast(page)).toContainText("Eintrag aus Nightscout entfernt");
  await expect(form.locator("[name=carbs]")).toHaveValue("60");
  await expect(form.locator("[name=insulin]")).toHaveValue("1");
});

// On the phone, from inside the open entry sheet, which covers the list above the day (2026-12-04).
test("an entry saved without network stays on the device and is sent once @phone", async ({ page, context }) => {
  await open(page);
  await addEntry(page, "manual");
  const form = page.locator("#entry-form");
  await form.locator("[name=carbs]").fill("15");
  await form.locator("[name=insulin]").fill("1.5");
  await context.setOffline(true);
  await page.click("#entry-submit");
  await expect(toast(page)).toContainText("bleibt auf dem Gerät");
  await expect(page.locator("#offline-banner")).toBeVisible();
  const unsent = page.locator("#entry-unsent-host .unsent_unsent");
  await expect(unsent).toContainText("15 g · 1,5 IE");
  await context.setOffline(false);
  await page.locator("#entry-unsent-host .banner-action", { hasText: "Senden" }).click();
  await expect(toast(page)).toContainText("Eintrag gespeichert");
  await expect(unsent).toHaveCount(0);
  await expect(page.locator("#offline-banner")).toBeHidden();
});

test("an unfinished entry survives a reload, and closing it asks first @phone", async ({ page }) => {
  await open(page);
  await addEntry(page, "manual");
  const carbs = page.locator("#entry-form [name=carbs]");
  await carbs.fill("42");
  await page.reload();
  await expect(page.locator("#entry-drawer")).toBeVisible();
  await expect(carbs).toHaveValue("42");
  let asked = "";
  page.once("dialog", dialog => {
    asked = dialog.message();
    dialog.dismiss();
  });
  await page.click("#entry-close");
  expect(asked).toContain("Daten gehen verloren");
  await expect(page.locator("#entry-drawer")).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await page.click("#entry-close");
  await expect(page.locator("#entry-drawer")).toBeHidden();
  await page.reload();
  await expect(page.locator(".appnav-item.active")).toBeVisible();
  await expect(page.locator("#entry-drawer")).toBeHidden();
});

test("a past day is reviewed: a meal changed on its card and the day checked @phone", async ({ page }) => {
  await open(page);
  // The red dot on Verlauf: a finished day has unchecked meals, and Verlauf opens that day.
  await expect(page.locator(".appnav-item[data-nav=history].has-pending")).toBeVisible();
  await page.click("[data-nav=history]");
  const shownDay = page.locator(".day_week-panel.is-current .day_week-day[aria-current=date]");
  await expect(shownDay).toHaveAttribute("data-day", /\d{4}-\d\d-\d\d/);
  const today = await page.evaluate(() => new Date().toLocaleDateString("sv-SE"));
  const day = (await shownDay.getAttribute("data-day")) ?? "";
  expect(day < today, `Verlauf opens an earlier day than ${today}: ${day}`).toBe(true);

  // The meal card saves through the server, which refuses an empty meal.
  const more = page.locator("#timeline .day_history-meal .day_history-more-entries").first();
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
  await page.locator("#timeline .day_history-meal .edit-entry").first().click();
  const card = page.locator("#edit-dialog[open]");
  await expect(card.locator(".entry-card_entry-sheet")).toBeVisible();
  const carbs = card.getByLabel("Kohlenhydrate in g");
  const insulin = card.getByLabel("Insulin in IE");
  const before = Number(await carbs.inputValue());
  await carbs.fill("0");
  await insulin.fill("0");
  await card.locator(".entry-card_card-foot .primary").click();
  await expect(toast(page)).toContainText("Bitte Kohlenhydrate, Insulin oder beides eintragen.");
  await expect(card).toBeVisible();
  await carbs.fill(String(before + 5));
  await insulin.fill("2");
  await card.locator(".entry-card_card-foot .primary").click();
  await expect(toast(page)).toContainText("Änderung in Nightscout gespeichert");
  await expect(card).toBeHidden();

  // "Tag als geprüft markieren" checks every meal of the day at once.
  await page.click("#check-day");
  await expect(page.locator("#review-summary.day_is-ok")).toBeVisible();
  await expect(page.locator("#check-day")).toHaveCount(0);
});

test("a changed dose setting is saved and kept @phone", async ({ page }) => {
  const openDoseSettings = async () => {
    await open(page, "settings");
    await page.locator("[data-settings-open]", { hasText: "Spritzhilfe" }).click();
    await expect(page.locator("[name=dose_target_mgdl]")).toBeVisible();
  };
  await openDoseSettings();
  const target = page.locator("[name=dose_target_mgdl]");
  const version = await page.locator("#settings-version").textContent();
  await target.fill("105");
  await page.locator(".settings_settings-save button[type=submit]").click();
  // A save stores a new settings version and draws the form anew.
  await expect(page.locator("#settings-version")).not.toHaveText(version ?? "");
  await expect(target).toHaveValue("105");
  await page.reload();
  await openDoseSettings();
  await expect(target).toHaveValue("105");
});
