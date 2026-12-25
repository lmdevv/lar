import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const script = fileURLToPath(new URL("./release-ci.sh", import.meta.url));

const sha = "a".repeat(40);

const repo = "owner/lar";

const run = {
  id: 23,
  event: "push",
  head_branch: "main",
  head_sha: sha,
  head_repository: { full_name: repo },
  status: "completed",
  conclusion: "success",
};

const stack = "account client against a local Convex";

const jobs = ["check", "unit tests", stack, "CI passed"].map((name) => ({
  name,
  head_sha: sha,
  conclusion: "success",
}));

// Serve the Actions responses and digest through the same gh commands the runners use.
const check = (workflow: typeof run, results = jobs, digest?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "release-ci-"));

  try {
    writeFileSync(
      join(dir, "gh"),
      `#!/usr/bin/env bash
set -eu
case "$1 $2" in
  "api repos/$GITHUB_REPOSITORY/actions/workflows/$WORKFLOW/runs?event=push&branch=main&head_sha=$GITHUB_SHA&per_page=1") echo "$RUNS" ;;
  "api repos/$GITHUB_REPOSITORY/actions/runs/23/jobs?filter=latest&per_page=100") echo "$JOBS" ;;
  "run download")
    [[ "$3" == 23 && "$7" == main-image && "$8" == -D ]]
    [[ -n "$DIGEST" ]] || exit 1
    echo "$DIGEST" > "$9/digest" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );

    const image = digest !== undefined;

    return spawnSync(script, image ? ["--image"] : ["--base", sha], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: repo,
        GITHUB_SHA: sha,
        WORKFLOW: image ? "image.yml" : "ci.yml",
        RUNS: JSON.stringify({ workflow_runs: [workflow] }),
        JOBS: JSON.stringify({ total_count: jobs.length, jobs: results }),
        DIGEST: digest,
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

it("accepts only a successful main push for the exact commit and repository", () => {
  expect(check(run).stdout).toBe("23\n");

  for (const mismatch of [
    { event: "pull_request" },
    { head_branch: "other" },
    { head_sha: "b".repeat(40) },
    { head_repository: { full_name: "fork/lar" } },
    { status: "in_progress" },
    { conclusion: "failure" },
  ]) {
    expect(check({ ...run, ...mismatch }).status).toBeGreaterThan(0);
  }
});

it("refuses skipped, failed or incomplete jobs even with a green aggregate", () => {
  for (const conclusion of ["skipped", "failure", "cancelled"]) {
    expect(
      check(
        run,
        jobs.map((job) => (job.name === stack ? { ...job, conclusion } : job)),
      ).status,
    ).toBeGreaterThan(0);
  }

  expect(check(run, jobs.slice(1)).status).toBeGreaterThan(0);
  expect(
    check(
      run,
      jobs.map((job) => ({ ...job, head_sha: "b".repeat(40) })),
    ).status,
  ).toBeGreaterThan(0);
  expect(
    check(
      run,
      jobs.map((job) => (job.name === stack ? { ...job, name: "unrelated" } : job)),
    ).status,
  ).toBeGreaterThan(0);
});

it("accepts only an immutable image digest from the matching successful main build", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  expect(check(run, jobs, digest).stdout).toBe(`${digest}\n`);
  expect(check({ ...run, conclusion: "failure" }, jobs, digest).status).toBeGreaterThan(0);
  expect(check(run, jobs, "").status).toBeGreaterThan(0);
  expect(check(run, jobs, "latest").status).toBeGreaterThan(0);
  expect(check(run, jobs, `${digest}\nbuild=false`).status).toBeGreaterThan(0);
});
