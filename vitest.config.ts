// The page's own logic without a browser (tests/web/*.test.ts): what the entry form fills, labels and keeps,
// the slider's dose and the connection state. Faster and steadier than a click test for the same rule.
import { defineConfig, mergeConfig } from "vitest/config";
import page from "./vite.config.ts";

export default mergeConfig(
  page,
  defineConfig({
    root: ".",
    test: {
      include: ["tests/web/**/*.test.ts"],
      environment: "happy-dom",
      setupFiles: ["tests/web/setup.ts"],
    },
  }),
);
