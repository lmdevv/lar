import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { cliEnv, grantArgs, GRANTS, KID_LIMITS, openJobs, pendingJobs, scanState } from "./core-seed.mjs";
import { standInEnv } from "./lib/test-shell.mjs";
import { ALBUMS, LIKES, LISTENERS, MUSIC_GRANTS, PLAYLISTS } from "./music-core-seed.mjs";

const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "core-seed-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("the core seed", () => {
  const record = (message, jobId) =>
    `lar-1  | ${JSON.stringify({ message, level: "INFO", annotations: { jobId, kind: "movies.trickplay" } })}`;

  test("counts a job open from its claim until it ends, in any order of lines", () => {
    const log = [
      record("CoreJobs.claimed", "a"),
      "2026-11-10T18:12:13Z INFO convex: not a job",
      record("CoreJobs.job_ended", "b"),
      record("CoreJobs.claimed", "b"),
      record("CoreJobs.claimed", "c"),
      '{"message":"CoreJobs.claimed", broken',
    ].join("\n");
    assert.deepEqual(openJobs(log), ["a", "c"]);
    assert.deepEqual(openJobs(`${log}\n${record("CoreJobs.job_ended", "a")}\n${record("CoreJobs.job_ended", "c")}`), []);
  });

  test("counts the jobs the core lists as running or never tried, not one that waits to retry", () => {
    const job = (jobId, status, attempts) => ({ jobId, status, attempts });
    assert.deepEqual(pendingJobs([job("a", "queued", 0), job("b", "running", 2), job("c", "queued", 1), job("d", "failed", 3)]), ["a", "b"]);
  });

  // A CLI that answers as $FAKE_JOBS and $FAKE_EXIT say, and a Docker with an empty log.
  const waitWith = (extra) => {
    const bin = join(scratch, "seed-bin");
    const cli = join(bin, "cli.mjs");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "docker"), "#!/usr/bin/env bash\n", { mode: 0o755 });
    writeFileSync(
      cli,
      `import { appendFileSync, readFileSync } from "node:fs";
const command = process.argv.slice(2).join(" ");
appendFileSync(process.env.FAKE_CALLS, command + "\\n");
const asked = readFileSync(process.env.FAKE_CALLS, "utf8").split("\\n").filter((line) => line === command).length;
if (asked > Number(process.env.FAKE_BUSY ?? 0)) process.exitCode = Number(process.env.FAKE_EXIT ?? 0);
if (process.exitCode) console.error("refused");
else if (command === "auth libraries list") console.log('{"page":[{"libraryId":"l1"}]}');
else if (command.startsWith("auth libraries get")) console.log('{"name":"Movies","scan":{"status":"succeeded","error":null}}');
else if (process.env.FAKE_PAGED === "1" && command.includes("queued")) {
  if (!command.includes("--cursor")) {
    console.log(JSON.stringify({ page: [{ jobId: "retry-1", status: "queued", attempts: 1 }], isDone: false, continueCursor: "p2" }));
  } else {
    console.log(JSON.stringify({ page: asked === 1 ? [{ jobId: "j2", status: "queued", attempts: 0 }] : [], isDone: true, continueCursor: "" }));
  }
} else console.log(JSON.stringify({ page: command.includes("queued") && asked === 1 ? [{ jobId: "j1", status: "queued", attempts: 0 }] : [] }));
`,
    );
    const calls = join(bin, `calls-${Object.values(extra).join("-")}`);
    const result = spawnSync("node", [here("core-seed.mjs"), "wait", "--state", bin, "--cli", cli, "--container", "c", "--want", "1"], {
      encoding: "utf8",
      env: { ...standInEnv(bin), FAKE_CALLS: calls, ...extra },
      timeout: 30_000,
    });
    return { ...result, calls: readFileSync(calls, "utf8") };
  };

  test("waits while the core lists a job no worker's log shows", () => {
    const result = waitWith({});
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /^first scans: busy 1 jobs\nfirst scans: done\n$/);
    assert.equal(result.calls.match(/^admin jobs list --status queued/gm).length, 4);
  });

  test("follows queued-job pagination before declaring scans idle", () => {
    const result = waitWith({ FAKE_PAGED: "1" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /^first scans: busy 1 jobs\nfirst scans: done\n$/);
    assert.match(result.calls, /^admin jobs list --status queued --limit 100 --cursor p2$/m);
  });

  test("stops at once when the CLI is refused for good", () => {
    for (const code of ["2", "3", "4"]) {
      const result = waitWith({ FAKE_EXIT: code });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, new RegExp(`lucia: lar auth libraries list exited ${code}: refused`));
      assert.equal(result.calls, "auth libraries list\n");
    }
  });

  test("waits for every library's scan and every job, and stops at a failed scan", () => {
    const library = (name, status, error = null) => ({ name, scan: status === null ? null : { status, error } });
    const done = [library("Movies", "succeeded"), library("Shows", "succeeded")];
    assert.equal(scanState(done, [], 2), "done");
    assert.equal(scanState(done.slice(0, 1), [], 2), "busy 1 of 2 libraries");
    assert.equal(scanState([done[0], library("Shows", "running")], [], 2), "busy scanning Shows");
    assert.equal(scanState([done[0], library("Shows", null)], [], 2), "busy scanning Shows");
    assert.equal(scanState(done, ["a"], 2), "busy 1 jobs");
    assert.equal(scanState([done[0], library("Shows", "failed", "no folder")], [], 2), "failed Shows: no folder");
  });

  test("shares each library with a person by id or with everyone", () => {
    const libraries = new Map([["Movies", "lib-m"], ["Shows", "lib-s"]]);
    const users = new Map([["mateo", "u-m"], ["aiko", "u-a"], ["kids", "u-k"]]);
    assert.deepEqual(grantArgs({ library: "Movies", principal: "aiko", level: "view" }, libraries, users), {
      resource: { type: "library", id: "lib-m" },
      principal: { kind: "user", userId: "u-a" },
      level: "view",
    });
    assert.deepEqual(grantArgs({ library: "Shows", principal: "household", level: "view" }, libraries, users).principal, {
      kind: "household",
    });
    assert.throws(() => grantArgs({ library: "Music", principal: "aiko", level: "view" }, libraries, users), /no library named Music/);
    assert.throws(() => grantArgs({ library: "Movies", principal: "sam", level: "view" }, libraries, users), /no user sam/);
    for (const grant of GRANTS) assert.ok(grantArgs(grant, libraries, users));
  });

  test("seeds music on the core with the demo data for the same people", () => {
    const libraries = new Map([["Music", "lib-u"]]);
    const users = new Map([["mateo", "u-m"], ["aiko", "u-a"], ["sam", "u-s"]]);
    assert.deepEqual(MUSIC_GRANTS.map((grant) => grantArgs(grant, libraries, users).principal), [
      { kind: "user", userId: "u-m" },
      { kind: "household" },
    ]);
    assert.equal(ALBUMS, 5);
    assert.deepEqual(PLAYLISTS.map((playlist) => [playlist.owner, playlist.name, playlist.songs.length]), [
      ["lucia", "Sunday morning", 4],
      ["lucia", "Deep focus", 4],
      ["mateo", "Lossless", 7],
      ["aiko", "Waltzes", 2],
    ]);
    assert.deepEqual(PLAYLISTS[0].share.map((share) => share.with), ["mateo", "aiko", "sam"]);
    assert.equal(Object.values(LIKES).flat().length, 6);
    assert.deepEqual(LISTENERS, ["lucia", "mateo", "aiko", "sam"]);
    assert.equal(KID_LIMITS.hideExplicitMusic, true);
  });

  test("gives each person's CLI their own config and none of the caller's servers", () => {
    const env = cliEnv("/state", "aiko", { PATH: "/bin", LAR_CORE_URL: "http://real", LAR_CORE_SIGN_IN_URL: "http://real/api/auth/sign-in", LAR_CORE_API_KEY: "k" });
    assert.deepEqual(env, { PATH: "/bin", XDG_CONFIG_HOME: "/state/cli/aiko" });
  });
});
