import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The setup page, which the app loads from its own files, so every path is relative. */
export default defineConfig({
  root: "src/setup",
  base: "./",
  resolve: { tsconfigPaths: true },
  plugins: [tailwindcss(), react()],
  build: { outDir: "../../dist/setup", emptyOutDir: true },
});
