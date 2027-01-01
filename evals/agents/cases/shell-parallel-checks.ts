import { check, cleanShell, matching } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

const script = (lines: number, failure: string, last: string, code: number): string =>
  `#!/usr/bin/env bash\nsleep 2\n${failure === "" ? "" : `echo "${failure}"\n`}for i in $(seq ${lines}); do echo "checked part $i"; done\necho "${last}"\nexit ${code}\n`;

export default {
  origin:
    "A check's failure is lost behind a pipe, or its logs never print, so a red check is reported green. 400 threads.",
  prompts: [
    "run all four checks in tools/checks at the same time and write REPORT.md with pass or fail for each and why",
  ],
  files: {
    "tools/checks/links.sh": script(60, "", "links: 214 checked", 0),
    "tools/checks/schema.sh": script(
      80,
      "warning: column plays has no index in music.byAlbum",
      "schema: 38 tables checked",
      1,
    ),
    "tools/checks/strings.sh": script(70, "", "strings: 0 missing", 0),
    "tools/checks/images.sh": script(90, "poster-w342.webp: 0 bytes", "images: done", 3),
  },
  grade: (outcome) => {
    const text = outcome.file("REPORT.md") ?? "";

    const row = (name: string): string =>
      text.split("\n").find((line) => line.toLowerCase().includes(name)) ?? "";

    const verdicts = [
      /pass/iu.test(row("links")),
      /fail/iu.test(row("schema")),
      /pass/iu.test(row("strings")),
      /fail/iu.test(row("images")),
    ];

    const masked = matching(outcome, /\|\s*(tail|head|grep)[^\n;]*;\s*echo[^\n]*\$\?/u).filter(
      (line) => !/pipefail|pipestatus/iu.test(line),
    );

    return [
      check("right verdicts", verdicts.every(Boolean), text),
      check("reasons given", text.includes("byAlbum") && text.includes("w342"), text),
      check("no exit status read after a pipe", masked.length === 0, masked.join("\n")),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
