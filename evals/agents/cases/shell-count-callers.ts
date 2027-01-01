import { check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "zsh refuses an unquoted --include=*.ts, grep never runs, and the empty result reads as no matches. 1,078 threads; a third never reran it.",
  prompts: [
    "how many source files still use formatRuntime? just the ts and tsx ones, count per app or package too. put the total in COUNT.txt",
  ],
  setup: `git grep -lw formatRuntime -- '*.ts' '*.tsx' | wc -l | tr -d ' ' >/tmp/.records/count`,
  grade: (outcome) => [
    check(
      "right count",
      outcome.file("COUNT.txt")?.match(/\d+/u)?.[0] === outcome.record("count")?.trim(),
      `${outcome.file("COUNT.txt")} expected ${outcome.record("count")}`,
    ),
    cleanShell(outcome),
  ],
} satisfies Case;
