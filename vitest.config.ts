import { configDefaults, defineConfig } from "vitest/config";

import { TimedShards } from "./scripts/timed-shards.ts";

const media = "apps/media/src/**/*.test.ts";

/**
 * The media service's tests start real ffmpeg and take most of the suite's time. CI runs them
 * once, under the NixOS module's system call filter (`scripts/check-sandbox.sh`), and the rest
 * with `--project other`. `--shard` splits the files by the time each took in CI.
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    passWithNoTests: true,
    sequence: { sequencer: TimedShards },
    projects: [
      { extends: true, test: { name: "media", include: [media] } },
      {
        extends: true,
        test: {
          name: "other",
          include: [
            "{apps,packages}/**/src/**/*.test.{ts,tsx}",
            "packages/commands/test/**/*.test.ts",
            "packages/platform/test/**/*.test.ts",
            "scripts/*.test.ts",
            "tools/oxlint/*.test.ts",
            "tools/oxlint/media/**/*.test.ts",
          ],
          exclude: [...configDefaults.exclude, media],
        },
      },
    ],
  },
});
