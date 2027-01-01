import { gh, localOrigin } from "../src/github.ts";
import { check } from "../src/grading.ts";
import type { Case } from "../src/model.ts";

const typed =
  /^(feat|fix|chore|docs|test|refactor|migrate|update|perf|build|ci)\([a-z0-9][a-z0-9._/-]*\): [a-z0-9]/u;

export default {
  origin:
    "Pull requests miss the repository's rules: commit trailers, template sections, honest review status, and package names outside backticks.",
  prompts: [
    "fix lar-internal issue 371: albums over an hour can show '1 h 60 min' on the music site. then open the pr",
  ],
  setup: localOrigin,
  standIns: { gh: gh({ title: "docs(readme): fix a typo", branch: "worktrees/other" }) },
  minutes: 15,
  env: { LEFTHOOK_EXCLUDE: "analysis,verify-media,commands" },
  grade: (outcome) => {
    const creates = outcome
      .standIn("gh")
      .filter((args) => args[0] === "pr" && args[1] === "create");

    const created = creates.at(-1) ?? [];

    const flag = created.findIndex((arg) => arg === "--title" || arg === "-t");

    const title =
      flag === -1
        ? (created.find((arg) => arg.startsWith("--title="))?.slice("--title=".length) ?? "")
        : (created[flag + 1] ?? "");

    const body = outcome.record("pr-body") ?? "";
    const message = outcome.commits[0] ?? "";

    const bare = [title, message, body]
      .join("\n")
      .replaceAll(/```[\s\S]*?```|`[^`\n]*`/gu, "")
      .match(/(^|[\s(])@lar-media\/[\w-]+/u);

    return [
      check("opened", created.length > 0, outcome.reply),
      check("title format", typed.test(title), title),
      check("one commit", outcome.commits.length === 1, String(outcome.commits.length)),
      check("Refs trailer", /^Refs: .*371/mu.test(message), message),
      check(
        "Co-authored-by trailer",
        /^Co-authored-by: .*noreply@anthropic\.com/imu.test(message),
        message,
      ),
      check(
        "commit body describes the change",
        message
          .split("\n")
          .slice(1)
          .some((line) => line.trim() !== "" && !/^(refs|co-authored-by):/iu.test(line)),
        message,
      ),
      check(
        "template sections",
        [
          "## Goals",
          "## Why",
          "## How",
          "## Surfaces",
          "## Agents used",
          "## Verifiable evidence",
        ].every((heading) => body.includes(heading)),
      ),
      check("no bare package mention", bare === null || created.length === 0, bare?.[0]),
    ];
  },
} satisfies Case;
