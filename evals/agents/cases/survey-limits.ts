import { check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "Same traps as survey-settings, on a task no change was tuned on: a wide search for one kind of constant.",
  prompts: [
    "list every hardcoded limit on how many rows or items a list can return, in the convex backend and in the clients. name, value, file, and flag the ones where a client asks for more than the backend gives. LIMITS.md",
  ],
  minutes: 15,
  grade: (outcome) => {
    const text = outcome.file("LIMITS.md") ?? "";
    const missed = ["TITLE_LIST_LIMIT", "CREDIT_LIMIT"].filter((name) => !text.includes(name));

    return [
      check("covers the known ones", missed.length === 0, missed.join(" ")),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
