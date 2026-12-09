import { defineConfig } from "@playwright/test";

/**
 * The desktop apps' end-to-end tests, which start each app with a fresh folder of saved data.
 * With `E2E_ELECTRON` set they run that Electron with the built app folders in `dist/`, as on a
 * NixOS host; otherwise they run the packaged apps in `release/`, as CI does.
 */
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  forbidOnly: process.env["CI"] !== undefined,
  reporter: process.env["CI"] === undefined ? "list" : [["list"], ["html", { open: "never" }]],
  use: { trace: "retain-on-failure" },
});
