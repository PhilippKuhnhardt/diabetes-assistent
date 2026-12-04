// The click tests (tests/e2e/journeys.spec.ts): a few critical journeys in a real browser against
// tests/e2e/server.py (fake Nightscout + the app on http://127.0.0.1:8765, serving dist/).
// No retries: a journey that fails once is a bug in the app or the test, not something to roll again
// (user decision 2026-12-04: flaky tests are not acceptable, click tests only for critical journeys).
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "*.spec.ts",
  // The journeys share one fake server; each starts a fresh browser context and leaves no state the others read.
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: process.env.APP_URL || "http://127.0.0.1:8765",
    timezoneId: "Europe/Berlin",
    locale: "de-DE",
    trace: "retain-on-failure",
  },
  // The phone is where the app is used: most journeys run there. Each journey is tagged with the layouts
  // it runs in, and only one of them changes data, so no journey changes the shared data twice.
  projects: [
    { name: "phone", grep: /@phone/, use: { ...devices["iPhone 13"], browserName: "chromium" } },
    { name: "desktop", grep: /@desktop/, use: { viewport: { width: 1360, height: 900 } } },
  ],
  webServer: {
    command: "uv run python tests/e2e/server.py",
    url: "http://127.0.0.1:8765/",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
