import { availableParallelism, totalmem } from "node:os";

import { configDefaults, defineConfig } from "vitest/config";

import { TimedShards } from "./scripts/timed-shards.ts";

const media = "apps/media/src/**/*.test.ts";

const GIB = 1024 ** 3;

const parseWorkerOverride = (raw: string | undefined): number | string | undefined => {
  if (raw === undefined) return undefined;

  const trimmed = raw.trim();

  if (trimmed === "") return undefined;

  if (/^(?:[1-9]\d?|100)%$/u.test(trimmed)) return trimmed;

  if (/^[1-9]\d*$/u.test(trimmed)) return Number(trimmed);

  return undefined;
};

/**
 * Local runs share the host across concurrent agent threads and stacks, where Vitest's default
 * (`availableParallelism - 1`) spawns dozens of fork processes and gigabytes of RSS per run.
 * Honor `VITEST_MAX_WORKERS`, leave CI runners uncapped, and otherwise bound workers by both
 * half the CPU threads and 4 GiB of RAM per worker (at most 6).
 */
const resolveMaxWorkers = (): number | string | undefined => {
  const override = parseWorkerOverride(process.env["VITEST_MAX_WORKERS"]);

  if (override !== undefined) return override;

  if (process.env["CI"] !== undefined && process.env["CI"] !== "") return undefined;

  return Math.max(
    1,
    Math.min(6, Math.floor(availableParallelism() / 2), Math.floor(totalmem() / (4 * GIB))),
  );
};

const maxWorkers = resolveMaxWorkers();

const testConfig = {
  passWithNoTests: true,
  sequence: { sequencer: TimedShards },
  projects: [
    // These tests start real ffmpeg beside each other, where 5 s is within the ordinary spread.
    { extends: true, test: { name: "media", include: [media], testTimeout: 30_000 } },
    {
      extends: true,
      test: {
        name: "other",
        include: [
          "{apps,packages}/**/src/**/*.test.{ts,tsx}",
          "packages/commands/test/**/*.test.ts",
          "packages/platform/test/**/*.test.ts",
          "scripts/*.test.ts",
          "tools/oxlint/media/**/*.test.ts",
        ],
        exclude: [...configDefaults.exclude, media],
      },
    },
  ],
};

/**
 * The media service's tests start real ffmpeg and take most of the suite's time. CI runs them
 * once, under the NixOS module's system call filter (`scripts/check-sandbox.sh`), and the rest
 * with `--project other`. `--shard` splits the files by the time each took in CI.
 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: maxWorkers === undefined ? testConfig : { ...testConfig, maxWorkers },
});
