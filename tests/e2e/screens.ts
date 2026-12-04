// Screenshot comparison of two builds of the page, the safety net for style changes that should not change the
// look (the CSS Modules move, 2026-12-02). Needs tests/e2e/server.py running; it serves the API, while this
// script hands the browser the page files of either build, so both are shot against the same data.
//
//   pnpm build && cp -r dist /tmp/base-dist      # on the commit to compare against
//   …change styles…, pnpm build
//   node tests/e2e/screens.ts /tmp/base-dist [candidate-dist=dist] [out-dir=/tmp/screens]
//
// Each view is shot on phone and desktop, light and dark, once per build right after each other; a view that
// differs is shot again (a minute can turn between the two shots), and what still differs is written to the
// out dir as base, candidate and a diff with the changed pixels in red. Exit code 1 when anything differs.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { type Browser, type BrowserContextOptions, chromium, devices, type Page } from "@playwright/test";

const BASE = process.env.APP_URL || "http://127.0.0.1:8765";
const [baseDist, candidateDist = "dist", outDir = "/tmp/screens"] = process.argv.slice(2);
if (!baseDist) {
  console.error("usage: node tests/e2e/screens.ts <base-dist> [candidate-dist] [out-dir]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
// SCREENS=dose limits the run to the views whose name (device-scheme-view) matches.
const only = new RegExp(process.env.SCREENS || "");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};
const yesterday = new Date(Date.now() - 86400000).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });

/** Serves the page's own files from `dist`, everything else (API, photos) from the running server. */
async function serveFrom(page: Page, dist: string) {
  await page.route(`${BASE}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    const file = join(dist, path === "/" ? "index.html" : path === "/login" ? "login.html" : path);
    let found = false;
    try {
      found = !path.startsWith("/api/") && statSync(file).isFile();
    } catch {}
    if (!found) return route.continue();
    await route.fulfill({
      status: 200,
      contentType: TYPES[extname(file)] || "application/octet-stream",
      body: readFileSync(file),
    });
  });
}

async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

async function open(page: Page, view: string) {
  await page.goto(`${BASE}/?view=${view}`);
  await page.waitForSelector("[data-nav][aria-current=page]");
  await settle(page);
}

async function entry(page: Page, compact: boolean, choice: string) {
  await open(page, "diary");
  if (compact || choice !== "manual") {
    await page.click("#nav-add");
    await page.waitForSelector("#add-dialog[open] [data-choice]");
    await page.click(`[data-choice=${choice}]`);
  }
  await settle(page);
}

async function historyDay(page: Page) {
  await open(page, "diary");
  await page.click("[data-nav=history]");
  await page.waitForSelector("#timeline");
  await settle(page);
  // A click right on the button: scrolling it into view would move the week strip under the pointer.
  await page.$eval(`[data-day="${yesterday}"]`, button => (button as HTMLButtonElement).click());
  await page.waitForSelector(`[data-day="${yesterday}"][aria-current=date]`);
  await settle(page);
}

type View = { name: string; full?: boolean; phoneOnly?: boolean; go: (page: Page, compact: boolean) => Promise<void> };
const SETTINGS = ["nightscout", "timezone", "vacation", "notify", "agent", "places", "language", "theme"]
  .concat(["isf", "ic", "target", "dose", "meals", "sport"])
  .map(
    (id): View => ({
      name: `settings-${id}`,
      phoneOnly: true,
      full: true,
      go: async page => {
        await open(page, "settings");
        await page.click(`[data-settings-open=${id}]`);
        await settle(page);
      },
    }),
  );
const VIEWS: View[] = [
  { name: "today", full: true, go: page => open(page, "diary") },
  {
    name: "dose",
    full: true,
    go: async (page, compact) => {
      await entry(page, compact, "manual");
      await page.fill("#entry-form [name=carbs]", "60");
      await page.waitForSelector("#dose-result input[type=range]");
      await settle(page);
    },
  },
  {
    name: "add",
    go: async page => {
      await open(page, "diary");
      await page.click("#nav-add");
      await page.waitForSelector("#add-dialog[open] [data-choice]");
      await settle(page);
    },
  },
  { name: "agent", go: (page, compact) => entry(page, compact, "meal") },
  { name: "exercise", full: true, go: (page, compact) => entry(page, compact, "exercise") },
  { name: "basal", full: true, go: (page, compact) => entry(page, compact, "basal") },
  {
    name: "card",
    go: async page => {
      await open(page, "diary");
      await page.click("#day-overview-recent button >> nth=0");
      await page.waitForSelector("#edit-dialog[open]");
      await settle(page);
    },
  },
  { name: "history", full: true, go: historyDay },
  {
    name: "history-entries",
    full: true,
    go: async page => {
      await historyDay(page);
      for (const more of await page.$$("#timeline button[aria-expanded=false]")) await more.click();
      await settle(page);
    },
  },
  {
    name: "window",
    go: async page => {
      await historyDay(page);
      await page.click(`#timeline button[aria-label="Zeitraum anpassen"] >> nth=0`);
      await page.waitForSelector("#window-dialog[open] #window-chart svg");
      await settle(page);
    },
  },
  {
    name: "sport-card",
    go: async page => {
      await historyDay(page);
      await page.click(`#timeline button:has-text("Joggen") >> nth=0`);
      await page.waitForSelector("#edit-dialog[open]");
      await settle(page);
    },
  },
  ...["meals", "sport", "basal"].map(
    (section): View => ({
      name: `werte-${section}`,
      full: true,
      go: async page => {
        await open(page, "analysis");
        await page.click(`#werte-sections [data-section=${section}]`);
        await settle(page);
      },
    }),
  ),
  ...["automatik", "gerichte"].map(
    (tab): View => ({ name: `analysis-${tab}`, full: true, go: page => open(page, `analysis&tab=${tab}`) }),
  ),
  { name: "settings", full: true, go: page => open(page, "settings") },
  ...SETTINGS,
  {
    name: "login",
    full: true,
    go: async page => {
      await page.goto(`${BASE}/login`);
      await settle(page);
    },
  },
];

const SETUPS: [string, BrowserContextOptions][] = [
  ["phone", devices["iPhone 13"]],
  ["desktop", { viewport: { width: 1360, height: 900 } }],
];

async function shoot(
  browser: Browser,
  dist: string,
  options: BrowserContextOptions,
  view: View,
  compact: boolean,
  now: Date,
) {
  const context = await browser.newContext({ ...options, timezoneId: "Europe/Berlin", locale: "de-DE" });
  const page = await context.newPage();
  await page.clock.setFixedTime(now);
  await serveFrom(page, dist);
  try {
    await view.go(page, compact).catch(async error => {
      await page.screenshot({ path: join(outDir, "failed.png"), fullPage: true });
      throw error;
    });
    return await page.screenshot({ fullPage: view.full, animations: "disabled", caret: "hide" });
  } finally {
    await context.close();
  }
}

/** Marks the pixels that differ in red over a pale copy of the base; returns their count. */
async function diff(browser: Browser, a: Buffer, b: Buffer, out: string) {
  const page = await browser.newPage();
  const result = await page.evaluate(
    async ([a, b]) => {
      const load = async (data: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        return image;
      };
      const [x, y] = [await load(a), await load(b)];
      const width = Math.max(x.width, y.width);
      const height = Math.max(x.height, y.height);
      const pixels = (image: HTMLImageElement) => {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, width, height);
      };
      const [p, q] = [pixels(x), pixels(y)];
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
      const out = context.createImageData(width, height);
      let changed = 0;
      for (let i = 0; i < p.data.length; i += 4) {
        const same = [0, 1, 2, 3].every(k => p.data[i + k] === q.data[i + k]);
        const grey = 255 - (255 - (p.data[i] ?? 0)) / 4;
        out.data.set(same ? [grey, grey, grey, 255] : [255, 0, 0, 255], i);
        if (!same) changed++;
      }
      context.putImageData(out, 0, 0);
      const blob = await canvas.convertToBlob();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let text = "";
      for (const byte of bytes) text += String.fromCharCode(byte);
      return { changed, png: btoa(text), size: `${x.width}×${x.height} / ${y.width}×${y.height}` };
    },
    [a.toString("base64"), b.toString("base64")],
  );
  await page.close();
  writeFileSync(out, Buffer.from(result.png, "base64"));
  return result;
}

const browser = await chromium.launch();
const differing: string[] = [];
for (const [device, options] of SETUPS) {
  for (const scheme of ["light", "dark"] as const) {
    for (const view of VIEWS) {
      const name = `${device}-${scheme}-${view.name}`;
      if ((view.phoneOnly && device !== "phone") || !name.match(only)) continue;
      const setup = { ...options, colorScheme: scheme };
      const compact = device === "phone";
      // Both shots of a pair see the same browser clock, so "now" lines and relative times match.
      let now = new Date();
      let a = await shoot(browser, baseDist, setup, view, compact, now);
      let b = await shoot(browser, candidateDist, setup, view, compact, now);
      if (!a.equals(b)) {
        now = new Date();
        a = await shoot(browser, baseDist, setup, view, compact, now);
        b = await shoot(browser, candidateDist, setup, view, compact, now);
      }
      if (a.equals(b)) {
        console.log(`same  ${name}`);
        continue;
      }
      writeFileSync(join(outDir, `${name}.base.png`), a);
      writeFileSync(join(outDir, `${name}.candidate.png`), b);
      const { changed, size } = await diff(browser, a, b, join(outDir, `${name}.diff.png`));
      console.log(`DIFF  ${name}: ${changed} pixels (${size})`);
      differing.push(name);
    }
  }
}
await browser.close();
console.log(differing.length ? `${differing.length} views differ, see ${outDir}` : "all views look the same");
process.exit(differing.length ? 1 : 0);
