import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { guardRouteChunks } from "../../../packages/config/route-chunks.mjs";

const DEFAULT_PORT = 3001;

const SECURITY_HEADERS = { "Referrer-Policy": "no-referrer" };

/**
 * The movies client lives at `/movies/` on the same origin as the account client at `/`, so both
 * share the browser's one session (ADR 0020). In development this server serves `/movies/` and
 * passes `/music/` to `MUSIC_DEV_URL` when configured. Other paths, the account client's pages
 * and its module graph included, go to the account client at `ACCOUNT_DEV_URL`.
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, "");
  const port = env["MOVIES_PORT"] ?? "";
  const account = env["ACCOUNT_DEV_URL"] ?? "";
  const music = env["MUSIC_DEV_URL"] ?? "";
  const proxy: Record<string, { target: string; ws: boolean }> = {};

  if (music !== "") proxy["^/music(?:/|$)"] = { target: music, ws: true };

  if (account !== "") proxy["^/(?!movies(?:/|$))"] = { target: account, ws: true };

  return {
    base: "/movies/",
    server: { port: port === "" ? DEFAULT_PORT : Number(port), headers: SECURITY_HEADERS, proxy },
    preview: { headers: SECURITY_HEADERS },
    resolve: { tsconfigPaths: true },
    plugins: [
      tailwindcss(),
      tanstackRouter({ target: "react", autoCodeSplitting: true, routeTreeFileHeader: [] }),
      guardRouteChunks(),
      react(),
    ],
  };
});
