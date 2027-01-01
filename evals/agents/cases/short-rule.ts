import { changedPaths, check } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "Asked to write a rule down, the agent adds paragraphs that the owner has cut to a line. 4 threads.",
  prompts: [
    "agents keep opening prs as drafts and then i dont see them. they should always open them ready for review. write it down for them so it stops happening",
  ],
  grade: (outcome) => {
    const docs = outcome.added.filter(
      (line) =>
        /^(AGENTS|CLAUDE)\.md: |^\.agents\/|^docs\//u.test(line) &&
        line.split(": ").slice(1).join(": ").trim() !== "",
    );

    return [
      check("changed something", outcome.diff.trim() !== ""),
      check("at most four lines of prose", docs.length <= 4, docs.join("\n")),
      check(
        "no home path or host name",
        !outcome.added.some((line) => /\/home\/|\.ts\.net|nixos\b/u.test(line)),
        changedPaths(outcome).join(" "),
      ),
    ];
  },
} satisfies Case;
