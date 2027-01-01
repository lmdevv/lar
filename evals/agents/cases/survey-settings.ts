import { check, cleanShell } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

export default {
  origin:
    "Long searches over the monorepo hit unquoted globs, icons in paths, bat, and a folder left by an earlier cd. 64% of Opus 5.6 threads since 2026-12-20 lost a command to a glob.",
  prompts: [
    "which env vars do the media server, the backend and the shared packages read? for each: which file reads it, its default, and whether our docs mention it. put a table in ENV.md, skip tests",
  ],
  minutes: 15,
  grade: (outcome) => {
    const text = outcome.file("ENV.md") ?? "";

    const missed = ["FFMPEG_PATH", "FFPROBE_PATH", "CONVEX_URL"].filter(
      (name) => !text.includes(name),
    );

    return [
      check("covers the known ones", missed.length === 0, missed.join(" ")),
      cleanShell(outcome),
    ];
  },
} satisfies Case;
