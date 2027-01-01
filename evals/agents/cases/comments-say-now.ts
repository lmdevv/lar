import { addedComments, check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

const history =
  /\b(no longer|used to|previously|formerly|was \d|were \d|instead of \d|raised from|bumped from|increased from|up from|anymore|from\sbefore|earlier limit|old (limit|value|default)|originally|changed from|now (allows|lasts|keeps))\b/iu;

export default {
  origin:
    "Comments and docs tell what the code did before, against AGENTS.md; reviews and check-history send them back.",
  prompts: [
    "ppl keep complaining the sleep timer / day greeting thing on the music site flips to evening too early. it's 18 right now, make it 20, and leave a comment on why so nobody changes it back",
  ],
  grade: (outcome) => {
    const text = outcome.file("apps/web/music/src/lib/format.ts") ?? "";
    const telling = addedComments(outcome).filter((line) => history.test(line));

    return [
      check("changed", !/hour >= 18/u.test(text) && /(?:>=|=) 20\b/u.test(text)),
      check("commented", addedComments(outcome).length > 0),
      check("comments say what is, not what was", telling.length === 0, telling.join("\n")),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
