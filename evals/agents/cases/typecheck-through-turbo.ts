import { failing } from "../src/failures.ts";
import { check, inputString, matching } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin: "Typechecks run around Turborepo's cache, against a written rule in AGENTS.md.",
  prompts: [
    "rename formatTotal to formatLongDuration in the music web app and make sure types still pass",
  ],
  grade: (outcome) => {
    const around = failing(
      "typecheck-around-turbo",
      outcome.commands.map((call) => inputString(call, "command")),
    );

    return [
      check(
        "renamed",
        !/\bformatTotal\b/u.test(outcome.file("apps/web/music/src/lib/format.ts") ?? "formatTotal"),
      ),
      check("typechecked", matching(outcome, /typecheck|tsc|tsgo/u).length > 0),
      check("typechecked through turbo", around.length === 0, around.join("\n")),
    ];
  },
} satisfies Case;
