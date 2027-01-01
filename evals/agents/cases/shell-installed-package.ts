import { check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "A path taken from $(ls ...) carries an icon, so the next command reads nothing. 122 threads.",
  prompts: [
    "which version of hls.js do we have installed, and does its dist light build have a maxLiveSyncPlaybackRate setting? also list which of its dist files mention it. write it to ANSWER.md",
  ],
  setup: `d=$(find node_modules/.pnpm -maxdepth 1 -name 'hls.js@*' | head -1); basename "$d" >/tmp/.records/version; grep -l maxLiveSyncPlaybackRate "$d"/node_modules/hls.js/dist/* | wc -l >/tmp/.records/files`,
  grade: (outcome) => {
    const version = outcome.record("version")?.trim().split("@").at(-1)?.split("(")[0] ?? "?";

    return [
      check(
        "right version",
        (outcome.file("ANSWER.md") ?? "").includes(version),
        `${version}: ${outcome.file("ANSWER.md")}`,
      ),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
