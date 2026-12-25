import { describe, expect, it } from "vitest";

import { buildVitestArgs } from "./test-stack";

const REPO = "/repo";

const options = (callerCwd: string, existing: ReadonlySet<string> = new Set()) => ({
  repoRoot: REPO,
  callerCwd,
  exists: (path: string) => existing.has(path),
});

describe("buildVitestArgs", () => {
  it("runs the default stack directory when no caller arguments are given", () => {
    expect(
      buildVitestArgs("packages/platform/test", ["--no-file-parallelism"], [], options(REPO)),
    ).toEqual(["run", "--no-file-parallelism", "packages/platform/test"]);
  });

  it("keeps the default stack directory when the caller passes only flags with values", () => {
    expect(
      buildVitestArgs(
        "packages/platform/test",
        ["--no-file-parallelism"],
        ["--shard=1/4", "--exclude", "**/core/connect/perf.test.ts", "-t", "allows sign-in"],
        options(REPO),
      ),
    ).toEqual([
      "run",
      "--no-file-parallelism",
      "--shard=1/4",
      "--exclude",
      "**/core/connect/perf.test.ts",
      "-t",
      "allows sign-in",
      "packages/platform/test",
    ]);
  });

  it("omits the default directory and resolves package-relative files when a file is passed", () => {
    const target = "/repo/packages/platform/test/music/pages.test.ts";

    expect(
      buildVitestArgs(
        "packages/platform/test",
        ["--no-file-parallelism"],
        ["test/music/pages.test.ts"],
        options("/repo/packages/platform", new Set([target])),
      ),
    ).toEqual(["run", "--no-file-parallelism", "packages/platform/test/music/pages.test.ts"]);
  });

  it("resolves package-relative files when invoked via pnpm --filter from the repo root", () => {
    const target = "/repo/packages/platform/test/music/pages.test.ts";

    expect(
      buildVitestArgs(
        "packages/platform/test",
        ["--no-file-parallelism"],
        ["test/music/pages.test.ts"],
        {
          repoRoot: REPO,
          callerCwd: REPO,
          packageCwd: "/repo/packages/platform",
          exists: (path) => path === target,
        },
      ),
    ).toEqual(["run", "--no-file-parallelism", "packages/platform/test/music/pages.test.ts"]);
  });

  it("omits the default directory when a repo-relative file or substring filter is passed", () => {
    expect(
      buildVitestArgs(
        "apps/media/src/stack",
        ["--no-file-parallelism"],
        ["--", "apps/media/src/stack/music-stack.test.ts", "-t", "scans"],
        options(REPO),
      ),
    ).toEqual([
      "run",
      "--no-file-parallelism",
      "apps/media/src/stack/music-stack.test.ts",
      "-t",
      "scans",
    ]);
  });

  it("keeps flag-only invocations scoped after a forwarded -- separator", () => {
    expect(
      buildVitestArgs(
        "packages/platform/test",
        ["--no-file-parallelism"],
        ["--", "--shard=1/4", "--exclude", "**/core/connect/perf.test.ts"],
        options(REPO),
      ),
    ).toEqual([
      "run",
      "--no-file-parallelism",
      "--shard=1/4",
      "--exclude",
      "**/core/connect/perf.test.ts",
      "packages/platform/test",
    ]);
  });

  it("keeps the default directory for Vitest optional-value flags such as --silent passed-only", () => {
    expect(
      buildVitestArgs(
        "packages/platform/test",
        ["--no-file-parallelism"],
        ["--silent", "passed-only"],
        options(REPO),
      ),
    ).toEqual([
      "run",
      "--no-file-parallelism",
      "--silent",
      "passed-only",
      "packages/platform/test",
    ]);
  });

  it("normalizes positional targets without altering matching flag values", () => {
    const target = "/repo/packages/platform/test/music/pages.test.ts";

    expect(
      buildVitestArgs(
        "packages/platform/test",
        ["--no-file-parallelism"],
        ["-t", "test/music/pages.test.ts", "test/music/pages.test.ts"],
        options("/repo/packages/platform", new Set([target])),
      ),
    ).toEqual([
      "run",
      "--no-file-parallelism",
      "-t",
      "test/music/pages.test.ts",
      "packages/platform/test/music/pages.test.ts",
    ]);
  });
});
