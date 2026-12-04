// Builds the page (web/) into dist/, which the Python server serves (app/server.py WEB).
// web/public/ is copied as it is: the login page, the stylesheets it shares with the app (tokens, base),
// the theme script, icons and the manifest must keep their names because they are served without login.
import { basename } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { writeModuleTypes } from "./scripts/css-module-types.ts";

/** Keeps the types of the CSS Modules current while `pnpm dev` or `pnpm build` runs. */
const cssModuleTypes = (): Plugin => ({
  name: "css-module-types",
  buildStart: () => void writeModuleTypes(),
  handleHotUpdate: ({ file }) => {
    if (file.endsWith(".module.css")) writeModuleTypes();
  },
});

// The Python server during `pnpm dev`: every path that is not a page module goes there.
const SERVER = "http://127.0.0.1:8765";

export default defineConfig({
  root: "web",
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    // Browsers with light-dark() and @layer, so the minifier leaves both as written.
    cssTarget: ["chrome123", "safari17.5", "firefox120"],
    sourcemap: true,
  },
  plugins: [cssModuleTypes()],
  css: {
    modules: {
      // `s.historyMeal` in the component for .history-meal in its module.
      localsConvention: "camelCaseOnly",
      // Readable and stable in the page: <module>_<class>, e.g. day_history-meal. Module names are unique.
      generateScopedName: (name, file) => `${basename(file, ".module.css")}_${name}`,
    },
  },
  oxc: {
    jsx: { runtime: "automatic", importSource: "preact" },
  },
  server: {
    port: 5173,
    proxy: Object.fromEntries(
      ["/api", "/login", "/logout", "/mcp", "/oauth", "/.well-known", "/health"].map(path => [path, SERVER]),
    ),
  },
});
