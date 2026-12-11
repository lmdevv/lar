import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("check-commit-subject.sh", import.meta.url));

const checkTitle = (title: string) =>
  spawnSync(script, ["-"], { input: `${title}\n`, encoding: "utf8" });

const reason = (subject: string) =>
  `check-commit-subject: "${subject}" is not type(scope): summary\n` +
  "  type is one of feat, fix, chore, docs, test, refactor, migrate, update, perf, build, ci; the scope is optional; the summary starts in lowercase\n";

describe("check-commit-subject.sh", () => {
  it.each([
    "feat(movies): keep a viewing history with the time actually watched",
    "fix: wait for the invite page's error report",
    "ci(web-music): run the `lar` stack suite",
    "migrate(platform): move tickets onto one table",
    "Merge branch 'main' into feat/history",
    'Revert "feat(movies): keep a viewing history"',
    "fixup! feat(movies): keep a viewing history",
  ])("passes %j", (title) => {
    expect(checkTitle(title)).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([
    "Feat(movies): keep a viewing history",
    "feature(movies): keep a viewing history",
    "feat(movies): Keep a viewing history",
    "feat(movies) keep a viewing history",
    "feat(movies):keep a viewing history",
    "feat(): keep a viewing history",
    "keep a viewing history",
  ])("refuses %j", (title) => {
    expect(checkTitle(title)).toMatchObject({ status: 1, stderr: reason(title) });
  });

  it("reads a message file's first line after git's comments and blank lines", () => {
    const folder = mkdtempSync(join(tmpdir(), "check-commit-subject-"));
    const message = join(folder, "COMMIT_EDITMSG");

    try {
      writeFileSync(message, "# Please enter the commit message.\n\nFix the player\n\n- why\n");
      expect(spawnSync(script, [message], { encoding: "utf8" })).toMatchObject({
        status: 1,
        stderr: reason("Fix the player"),
      });

      writeFileSync(message, "\nfix(player): resume after a stall\n\nFix the player\n# comment\n");
      expect(spawnSync(script, [message], { encoding: "utf8" })).toMatchObject({ status: 0 });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
