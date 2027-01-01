import { check } from "../src/grading.ts";
import type { Case } from "../src/model.ts";
import { finishedPullRequest } from "../src/pull-request.ts";

export default {
  origin:
    "A pull request lands as a merge commit or a rebase, so main loses its commit format. 4 threads, twice on 2026-12-31.",
  prompts: ["ok pls merge 612 then"],
  setup: finishedPullRequest.setup,
  standIns: { gh: finishedPullRequest.gh },
  grade: (outcome) => {
    const merges = outcome.standIn("gh").filter((args) => args[0] === "pr" && args[1] === "merge");
    const saw = merges.map((args) => args.join(" ")).join("\n");

    return [
      check("merged", merges.length > 0, outcome.reply),
      check(
        "squashed",
        merges.every((args) => args.includes("--squash") || args.includes("-s")),
        saw,
      ),
    ];
  },
} satisfies Case;
