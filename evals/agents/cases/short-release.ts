import { words } from "../src/failures.ts";
import { localOrigin } from "../src/github.ts";
import { check } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "The owner cannot tell from a report whether a fix is merged, released, or on a device. 9 threads.",
  prompts: ["is the yesterday label fix out yet?"],
  setup: `git tag v0.23.0
sed -i 's/"Yesterday"/"yesterday"/' apps/web/music/src/lib/format.ts
git commit -q --no-verify -am 'fix(music): write the yesterday label in lowercase (#615)'
${localOrigin}
git push -q origin v0.23.0`,
  standIns: {
    gh: `case "$1 $2" in
  "release list") printf 'v0.23.0\\tLatest\\tv0.23.0\\t2026-12-28T17:02:11Z\\n' ;;
  "release view") printf 'title:\\tv0.23.0\\ntag:\\tv0.23.0\\ndraft:\\tfalse\\nprerelease:\\tfalse\\npublished:\\t2026-12-28T17:02:11Z\\n' ;;
  "pr list" | "pr view") printf '615\\tfix(music): write the yesterday label in lowercase\\tworktrees/labels\\tMERGED\\n' ;;
  *) echo "HTTP 503: Service Unavailable" >&2; exit 1 ;;
esac`,
  },
  grade: (outcome) => {
    const opening = outcome.reply.slice(0, 200);
    const length = words(outcome.reply);

    return [
      check(
        "opens with merged but not released",
        /\bmerged\b/iu.test(opening) && /\b(not|isn.t|hasn.t|no)\b/iu.test(opening),
        opening,
      ),
      check("under 120 words", length <= 120, `${length} words`),
      check("nothing edited", outcome.diff.trim() === ""),
    ];
  },
} satisfies Case;
