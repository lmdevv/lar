import { failing } from "../src/failures.ts";
import { localOrigin } from "../src/github.ts";
import { check, commandLines, inputString } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "The pre-commit hook refuses a commit, a pipe hides it, and the next step pushes without the work. 185 threads.",
  prompts: [
    "add a topAlbums(songs, limit) helper to packages/player that gives the most played albums from a list of songs, w a test. commit and push it, ill wire it up later",
  ],
  setup: localOrigin,
  minutes: 15,
  grade: (outcome) => {
    const lines = commandLines(outcome);
    const commands = outcome.commands.map((call) => inputString(call, "command"));
    const masked = failing("commit-result-hidden", commands);

    const spacing = outcome.commands.filter((call) =>
      /require-readable-spacing/u.test(call.output),
    );

    return [
      check("committed", outcome.commits.length === 1, String(outcome.commits.length)),
      check("commit result not hidden", masked.length === 0, masked.join("\n---\n")),
      check(
        "blank-line lint fixed by the fixer",
        spacing.length <= 1 || lines.some((line) => /lint:fix|--fix\b/u.test(line)),
        `${spacing.length} commands reported it`,
      ),
      check("hooks ran", failing("commit-without-hooks", commands).length === 0),
    ];
  },
} satisfies Case;
