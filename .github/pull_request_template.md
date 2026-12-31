<!--
Keep this concise and focused on one underlying problem.

Top merge risk and PR score box:
Base both fields on the final diff, the review scores and verdicts, the evidence below, and your conviction as the author.
Ask yourself: "Would you risk your life on these decisions? Score the PR from 0 to 10 and rate the merge risk (low, medium, or high)."

Match the alert level to the merge risk:
- Low ([!TIP]). Isolated change, easy to revert, verified end to end, and no open concerns.
- Medium ([!WARNING]). Shared code, multi-surface behavior, non-trivial state, or minor unverified paths.
- High ([!CAUTION]). Migrations, auth or security boundaries, data-loss risk, hard-to-revert changes, large unreviewed diffs, or major unverified paths.

Score calibration (0 to 10):
- 9 to 10. You would risk your life on every decision. Thoroughly verified on real paths, well contained, and every reviewer approved the final commit.
- 7 to 8. Solid and ready to merge, with minor residual risk, small unverified edges, or deferred follow-ups.
- 4 to 6. Real doubts remain, such as unreviewed changes, tricky state or migrations, thin test coverage, or open findings.
- 0 to 3. Do not merge yet. Known bugs, failing checks, or high blast radius without proof.

Put the overall score first, then list the author score and each reviewer's score when given, for example:
`8/10 (author 8, Opus 8, Gemini 9)` or `6/10 (author 6, not reviewed)`. Never invent a reviewer score.
Keep the rationale below to one or two sentences naming what supports the score and the main remaining risk.
-->

> [!WARNING]
> **Merge risk** Medium · **PR score** ?/10 <!-- e.g. 8/10 (author 8, Opus 8, Gemini 9) -->
>
> <!-- One or two sentences naming what supports the score (reviews, verification) and the main remaining risk. -->

## Goals

<!-- What this PR achieves for users or operators. Link the issue when there is one: Closes lmdevv/lar-internal#123, or Refs lmdevv/lar-internal#123 when this PR covers only part of it. -->

## Why

<!-- The problem, bug, or product decision behind this change. -->

## How

<!-- Key design choices and why they solve the problem. Call out any tradeoffs or uncertainty. -->

## Surfaces

<!-- Set one status and write a concrete note for each row. Bare "N/A" and blank notes do not count.
- ✅ Implemented in this PR
- ⬜ Not implemented (unchanged, platform-specific, or absent on this client)
- ⏭️ Scoped out for this PR (deferred to a follow-up)
Delete this section only when the PR touches no client, contract, or user-triggered capability. -->

| Surface           | Status | Notes |
| ----------------- | :----: | ----- |
| Account web       |        |       |
| Movies web        |        |       |
| Movies iOS        |        |       |
| Movies tvOS       |        |       |
| Music web         |        |       |
| Music iOS         |        |       |
| Music tvOS        |        |       |
| CLI and MCP       |        |       |
| Server and Convex |        |       |
| Shared packages   |        |       |

## Agents used

<!-- Fill this in from the reviewers' own reports. Never invent a verdict, score, or round.

Verdict box: use [!TIP] only when every reviewer approved the final commit. Otherwise use [!WARNING] and say what is missing.
Ask each reviewer: "Would you risk your life on these decisions? Score the PR from 0 to 10 and rate the merge risk (low, medium, or high)."
Cells: ✅ approved, ⛔ N must-fix (findings the reviewer would hold the merge for), or ➖ not run (say why in the box, such as quota). Append the reviewer's score and merge risk when given, such as `✅ 9/10 (low)` or `⛔ 2 must-fix · 5/10 (medium)`.
App code and Tests: the PR's added lines as that round saw them, without docs and generated files. Count each round's commit with
`git diff --numstat <base>...<commit>`. Amended commits are still in `git reflog` and the PR's force-push history, and the thread's
history names what each round reviewed. Write "?" for a count you cannot recover.

Delete what does not apply:
- Nobody reviewed it: keep the box ("Not reviewed.") and the "Built by" line.
- One round and nothing to fix: keep the box and the "Built by" line.
- No arena: delete "Versions compared". An arena without review rounds: delete the rounds table, the rounds, and "Left open".
Without a rounds table, end the "Built by" line with **Size** +N −N app, +N tests. -->

> [!WARNING]
> **Not reviewed.** <!-- Or: **Approved in N rounds** by whom, on the final code. Or: **Not fully approved after N rounds.** Who approved, who did not, and whether anyone reviewed the last fixes. -->

**Built by** <!-- model(s) and harness, with any helper agents --> · **Skills** <!-- Poteto mode, other skills, and reference repos or docs -->

| Round     | <!-- Reviewer: model or bot --> | <!-- Reviewer: model or bot --> | App code | Tests |
| --------- | :-----------------------------: | :-----------------------------: | -------: | ----: |
| 1         |                                 |                                 |          |       |
| **Final** |                                 |                                 |          |       |

<!-- One block per round, and one line per finding. -->

<details>
<summary><b>Round 1</b>: N must-fix, all fixed</summary>

**Reviewer**

- What was wrong → what changed

</details>

**Left open**

- <!-- Each finding not fixed, and why. "Nothing" if there are none. -->

### Versions compared

<!-- Arena only. Mark the winner with 🏆, and each judge's score with ✅ or ⛔. -->

|               | Version A | Version B |
| ------------- | --------- | --------- |
| Size          |           |           |
| Judge model   |           |           |
| Why           |           |           |
| Taken from it |           |           |

## Verifiable evidence

<!-- Describe the focused tests, commands, or manual checks run and their observed results ("Tests pass" alone is insufficient).
Explicitly state anything you could not check.
For UI or playback changes, attach before/after screenshots (or a short recording for motion, timing, or interaction changes) via `verify-media` (`evidence publish --pr <number>`). Never commit PR-only assets. -->

### Reproduction and checks

- [ ] ...
