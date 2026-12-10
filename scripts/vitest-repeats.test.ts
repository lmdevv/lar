import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

// The run under test is a fresh Vitest, not a worker of this one.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
);

describe("vitest.config.ts", () => {
  it.each([["--repeats", "2"], ["--repeats=2"]])(
    "refuses %s and prints the loop to use instead",
    (...repeats) => {
      const { status, stdout, stderr } = spawnSync(
        "node_modules/.bin/vitest",
        ["run", ...repeats, "--project", "other", "scripts/matches-no-test-file"],
        { cwd: root, env, encoding: "utf8" },
      );

      expect(status).toBe(1);
      expect(`${stdout}${stderr}`).toContain(
        "Repeat in fresh processes that stop at the first failure: (for run in $(seq 20); do pnpm test <paths> || exit; done)",
      );
    },
    30_000,
  );
});
