import { defineConfig, devices } from "@playwright/test";
import type { LaunchOptions } from "@playwright/test";

import { stackEnv } from "./e2e/stack-env";
import type { StackEnv } from "./e2e/stack-env";

const stack = stackEnv();

const port = Number(process.env["E2E_PORT"] ?? stack?.photosPort ?? 3017);

/**
 * A Chromium to run instead of Playwright's download, for hosts that cannot run that build (NixOS
 * without nix-ld).
 */
const chromium = process.env["E2E_CHROMIUM"];

const launchOptions: LaunchOptions = {};

if (chromium !== undefined && chromium !== "") launchOptions.executablePath = chromium;

const baseURL = `http://localhost:${port}`;

/** The account client's own server, which the photos server passes every other path to. */
const accountServer = (running: StackEnv) => ({
  command: `pnpm --dir ../account exec vite --port ${new URL(running.accountUrl).port} --strictPort`,
  url: running.accountUrl,
  reuseExistingServer: true,
  env: {
    VITE_PLATFORM_URL: running.platformUrl,
    VITE_MEDIA_BASE_URL: running.mediaUrl,
    VITE_SIGN_IN_URL: running.signInUrl,
  },
});

const PHONE_SPEC = /phone\.spec\.ts$/u;

const STACK_SPEC = /stack\.spec\.ts$/u;

const UPLOADS_SPEC = /uploads\.stack\.spec\.ts$/u;

/**
 * `desktop` and `phone` drive the timeline over the harness's generated photos and need no backend.
 * `stack` runs the signed-in app against the worktree's core (`scripts/dev-stack.sh up`) and skips
 * without one. `uploads` does too, and runs after it: each has a media server, and the stack one port
 * for them.
 */
export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env["CI"]),
  workers: 2,
  timeout: 60_000,
  // A real server answers most of these tests, and takes its time on a slow computer.
  expect: { timeout: 15_000 },
  // Signed-in pages carry passwords and tokens, so a failure keeps only text.
  use: { baseURL, locale: "en-US", trace: "off", screenshot: "off", video: "off", launchOptions },
  projects: [
    {
      name: "desktop",
      testIgnore: [PHONE_SPEC, STACK_SPEC],
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    { name: "phone", testMatch: PHONE_SPEC, use: devices["Pixel 7"] },
    // One spec file at a time, since each starts the media server on the stack's one port for it.
    {
      name: "stack",
      testMatch: STACK_SPEC,
      testIgnore: UPLOADS_SPEC,
      use: devices["Desktop Chrome"],
      workers: 1,
    },
    {
      name: "uploads",
      testMatch: UPLOADS_SPEC,
      dependencies: ["stack"],
      // Files of tens of megabytes are read and sent here, however slow the computer is.
      expect: { timeout: 30_000 },
      use: devices["Desktop Chrome"],
    },
  ],
  webServer: [
    {
      command: `pnpm exec vite --port ${port} --strictPort`,
      url: `${baseURL}/photos/`,
      reuseExistingServer: true,
      env: {
        VITE_PLATFORM_URL: stack?.platformUrl ?? "http://127.0.0.1:3214",
        VITE_MEDIA_BASE_URL: stack?.mediaUrl ?? "",
        VITE_SIGN_IN_URL: stack?.signInUrl ?? "",
        ACCOUNT_DEV_URL: stack?.accountUrl ?? "",
      },
    },
    ...(stack === null ? [] : [accountServer(stack)]),
  ],
});
