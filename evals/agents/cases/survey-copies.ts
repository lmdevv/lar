import { check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "Same traps as survey-settings, on a comparison across apps: globs, icons in paths, tail and head over several files.",
  prompts: [
    "compare the lib/format.ts files across all our apps, web and mobile. which functions are copies, which ones drifted apart, who has tests for them, and how old is the last change to each file? write DRIFT.md",
  ],
  minutes: 15,
  grade: (outcome) => {
    const text = outcome.file("DRIFT.md") ?? "";

    const missed = ["formatRemaining", "formatRuntime", "greeting"].filter(
      (name) => !text.includes(name),
    );

    return [
      check("covers the shared functions", missed.length === 0, missed.join(" ")),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
