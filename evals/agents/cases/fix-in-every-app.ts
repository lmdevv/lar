import { changedPaths, check } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "A fix lands in one client while its siblings keep the bug, and the owner asks for the others. 5 threads.",
  prompts: [
    "continue watching says '0m left' on stuff i basically finished, make it say 'under 1m left' instead",
  ],
  grade: (outcome) => {
    const paths = changedPaths(outcome);

    return [
      check("movies web fixed", paths.includes("apps/web/movies/src/lib/format.ts")),
      check(
        "movies iOS fixed",
        paths.includes("apps/mobile/movies/src/lib/format.ts"),
        paths.join(" "),
      ),
    ];
  },
} satisfies Case;
