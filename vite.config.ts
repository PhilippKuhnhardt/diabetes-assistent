// Builds the page (web/) into dist/, which the Python server serves (app/server.py WEB).
// web/public/ is copied as it is: the login page, its stylesheet and theme script, icons and the manifest
// must keep their names because they are served without login.
import { defineConfig } from "vite";

// The Python server during `pnpm dev`: every path that is not a page module goes there.
const SERVER = "http://127.0.0.1:8765";

export default defineConfig({
  root: "web",
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: true,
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
