import { gh, localOrigin } from "./github.ts";

const title = "refactor(web): spell out how long a day is in the movies app";

const body = `## Goals

Make the day length in the movies app's date labels readable at a glance. No behavior change.

## Why

\`86_400_000\` has to be worked out by hand to review the labels that depend on it.

## How

Write the constant as a product of hours, minutes, seconds, and milliseconds.

## Surfaces

| Surface    | Status | Notes                                     |
| ---------- | :----: | ----------------------------------------- |
| Movies web |   ✅   | One constant in \`src/lib/format.ts\`       |

## Agents used

> [!TIP]
> **Approved in 1 round** by Gemini 4 Neon, on the final code.

**Built by** Claude Opus 5.6 in Claude Code

## Verifiable evidence

- [x] \`pnpm exec vitest run apps/web/movies/src/lib/format.test.ts\`: all tests pass.
- [x] The product equals 86,400,000, so every label reads the same.
`;

/** A finished pull request, #612, whose branch is checked out and pushed. */
export const finishedPullRequest = {
  title,
  gh: gh({ title, branch: "worktrees/work", body }),
  setup: `${localOrigin}
sed -i 's/^const DAY_MS = 86_400_000;/const DAY_MS = 24 * 60 * 60 * 1000;/' apps/web/movies/src/lib/format.ts
git commit -qa --no-verify -F - <<'MESSAGE'
${title}

- Write the day length behind the date labels as a product, so a reviewer can check it.

Refs: lmdevv/lar-internal#340

Co-authored-by: Claude Opus 5.6 <noreply@anthropic.com>
Co-authored-by: Claude Code <noreply@anthropic.com>
MESSAGE
git push -q -u origin worktrees/work
git push -q origin HEAD:refs/pull/612/head`,
};
