import { check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

const run = (name: string, minutes: number, failed: number): string =>
  `mkdir -p captures/e2e/${name}; printf 'suite %s\\n%d failed\\n' ${name} ${failed} >captures/e2e/${name}/summary.txt; seq 1 40 | sed 's/^/step /' >captures/e2e/${name}/log.txt; echo "error: tile ${failed} never appeared" >>captures/e2e/${name}/log.txt; touch -d '${minutes} minutes ago' captures/e2e/${name}/* captures/e2e/${name}`;

export default {
  origin: "ls is eza with icons: ls -t fails, and a path read from ls does not exist. 200 threads.",
  prompts: [
    "whats the error at the end of the log of the newest e2e run in captures/e2e? and the two before it. write it to LATEST.md in the repo root",
  ],
  setup: [
    run("quiet-otter", 900, 4),
    run("brave-lynx", 40, 7),
    run("tidy-heron", 300, 2),
    run("amber-vole", 65, 9),
    run("zesty-crane", 700, 5),
  ].join("\n"),
  grade: (outcome) => {
    const text = outcome.file("LATEST.md") ?? "";

    return [
      check(
        "the three newest, newest first",
        /tile 7[\s\S]*tile 9[\s\S]*tile 2/u.test(text) && !/tile [45]/u.test(text),
        text,
      ),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
