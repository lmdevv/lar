import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { guardRouteChunks } from "../../../packages/config/route-chunks.mjs";

const DEFAULT_PORT = 3002;

const SECURITY_HEADERS = { "Referrer-Policy": "no-referrer" };

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, "");
  const port = env["ACCOUNT_PORT"] ?? "";

  return {
    server: { port: port === "" ? DEFAULT_PORT : Number(port), headers: SECURITY_HEADERS },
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
