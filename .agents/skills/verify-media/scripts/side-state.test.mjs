import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { recordOf, runs, startOf, stop } from "./lib/process-owner.mjs";
import { claim, move, owns, phaseOf, read, sides, takeOver, update, worktreeGone } from "./lib/side-state.mjs";
import { shellEnv } from "./lib/test-shell.mjs";

const sideStateJs = fileURLToPath(new URL("lib/side-state.mjs", import.meta.url));
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "side-state-test-")));
const started = [];
after(() => {
  for (const child of started) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

/** A process whose command line holds `mark`; `script` is what it runs. */
const start = (mark, { script = "setInterval(() => {}, 1000)", detached = false } = {}) => {
  const child = spawn("node", ["-e", `${script}; console.log("up")`, mark], { detached, stdio: ["ignore", "pipe", "ignore"] });
  started.push(child);
  child.ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(signal ?? code)));
  child.up = new Promise((resolve) => child.stdout.once("data", resolve));
  return child;
};
const cli = (...args) => spawnSync("node", [sideStateJs, ...args], { encoding: "utf8" });
const newSide = async (name, worktree = scratch) => {
  const state = join(scratch, name, "after");
  assert.equal(await claim(state, { run: name, side: "after", worktree, memory: "6g", pid: undefined }), true);
  return state;
};

describe("process ownership", () => {
  test("a record is its own process alone: the same start and the same command", async () => {
    const child = start("mark-a");
    const record = await recordOf({ pid: child.pid, cmdMatch: "mark-a" });
    assert.equal(record.startedAt, startOf(child.pid));
    assert.equal(runs(record), true);
    assert.equal(runs({ ...record, startedAt: "another boot/1" }), false, "the pid went to another process");
    assert.equal(runs({ ...record, cmdMatch: "mark-b" }), false, "another command");
    assert.equal(await stop({ ...record, startedAt: "another boot/1" }), "gone");
    assert.equal(await stop({ ...record, startedAt: null, cmdMatch: "mark-b" }), "gone");
    assert.equal(child.exitCode, null, "neither was signaled");
    assert.equal(await stop(record), "terminated");
    assert.equal(await child.ended, "SIGTERM");
    assert.equal(runs(record), false);
    assert.equal(await stop(record), "gone");
  });

  test("refuses a pid that runs something else, and answers null for one that ended", async () => {
    await assert.rejects(recordOf({ pid: process.pid, cmdMatch: "no such command" }), /does not run "no such command"/);
    const child = start("short", { script: "" });
    await child.ended;
    assert.equal(await recordOf({ pid: child.pid, cmdMatch: "short" }), null);
  });

  test("kills a process that ignores the stop", async () => {
    const child = start("stubborn", { script: 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' });
    await child.up;
    assert.equal(await stop(await recordOf({ pid: child.pid, cmdMatch: "stubborn" }), { graceMs: 200 }), "killed");
    assert.equal(await child.ended, "SIGKILL");
  });

  test("lets a group's leader finish with its children, then ends whoever is left", async () => {
    const note = join(scratch, "leader-note");
    // The leader asks its child something after the stop; a child that was signaled too can't answer.
    const script = `const { spawn } = require("child_process");
      const child = spawn("node", ["-e", 'process.stdin.on("data", () => process.stdout.write("alive")); setInterval(() => {}, 1000)', "grouped-child"], { stdio: ["pipe", "pipe", "ignore"] });
      process.on("SIGTERM", () => { child.stdin.write("?"); child.stdout.once("data", (text) => { require("fs").writeFileSync(${JSON.stringify(note)}, text); process.exit(0); }); })`;
    const leader = start("grouped", { script, detached: true });
    await leader.up;
    await sleep(200);
    const record = await recordOf({ pid: leader.pid, group: true, cmdMatch: "grouped" });
    assert.equal(record.pgid, leader.pid);
    assert.equal(await stop(record, { graceMs: 1_000 }), "killed", "the child outlived its leader until the kill");
    assert.equal(readFileSync(note, "utf8"), "alive");
    assert.equal(await stop(record), "gone");
  });

  test("stops surviving process-group children after the leader dies even when their argv differs", async () => {
    const childPidFile = join(scratch, "orphan-child.pid");
    const script = `const { spawn } = require("child_process");
      const child = spawn("node", ["-e", "setInterval(() => {}, 1000)", "different-worker-argv"], { stdio: "ignore" });
      require("fs").writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
      setInterval(() => {}, 1000)`;
    const leader = start("browser.mjs serve --state /tmp/x --base http://localhost:1", { script, detached: true });
    await leader.up;
    const record = await recordOf({ pid: leader.pid, group: true, cmdMatch: "browser.mjs serve --state /tmp/x " });
    const childPid = Number(readFileSync(childPidFile, "utf8"));
    leader.kill("SIGKILL");
    await leader.ended;
    // A record from another boot never touches the surviving group.
    assert.equal(await stop({ ...record, startedAt: "another boot/1" }, { graceMs: 200 }), "gone");
    assert.doesNotThrow(() => process.kill(childPid, 0));
    const how = await stop(record, { graceMs: 500 });
    assert.ok(how === "terminated" || how === "killed", how);
    assert.throws(() => process.kill(childPid, 0), /ESRCH/);
  });
});

describe("side.json", () => {
  test("takes a side once, and records who works on it", async () => {
    const state = await newSide("claims");
    assert.equal(await claim(state, { run: "claims", side: "after", worktree: scratch, memory: "6g" }), false);
    assert.deepEqual(read(state), {
      run: "claims", side: "after", phase: "starting", worktreePath: scratch, hardware: null, memoryLimit: "6g", processes: {},
    });
    assert.deepEqual(readdirSync(state), ["side.json"], "no partial file or lock stays");
    assert.equal(read(join(scratch, "claims", "before")), null);
  });

  test("a phase whose helper is gone is failed, and only a known phase is written", async () => {
    const state = await newSide("phases");
    assert.equal(phaseOf(read(state)), "failed", "nobody is starting it");
    const helper = start("verify-media.sh");
    await move(state, "upgrading", helper.pid);
    assert.equal(cli("phase", "--state", state).stdout, "upgrading\n");
    helper.kill();
    await helper.ended;
    assert.equal(cli("phase", "--state", state).stdout, "failed\n");
    await move(state, "ready");
    assert.equal(cli("phase", "--state", state).stdout, "ready\n");
    assert.deepEqual(read(state).processes, {}, "a side at rest has no helper");
    await assert.rejects(move(state, "sleeping"), /a side's phase is/);
  });

  test("keeps every one of many writes at once", async () => {
    const state = await newSide("writers");
    const children = Array.from({ length: 6 }, (_, i) => start(`writer-${i}`));
    const codes = await Promise.all(
      children.map((child, i) => new Promise((resolve) => {
        spawn("node", [sideStateJs, "record", "--state", state, `p${i}`, "--pid", String(child.pid), "--cmd", `writer-${i}`]).once("exit", resolve);
      })),
    );
    assert.deepEqual(codes, codes.map(() => 0));
    assert.deepEqual(Object.keys(read(state).processes).sort(), ["p0", "p1", "p2", "p3", "p4", "p5"]);
    assert.equal(cli("runs", "--state", state, "p3").status, 0);
    assert.equal(cli("stop", "--state", state, "p3").status, 0);
    assert.equal(cli("runs", "--state", state, "p3").status, 1);
    assert.equal(read(state).processes.p3, undefined);
  });

  test("takes over the lock of a writer that died, and never brings a removed side back", async () => {
    const state = await newSide("locks");
    const dead = start("dead", { script: "" });
    await dead.ended;
    writeFileSync(join(state, "side.json.lock"), String(dead.pid));
    await update(state, (side) => ({ ...side, hardware: "qsv" }));
    assert.equal(cli("get", "--state", state, "hardware").stdout, "qsv\n");
    // A 0-byte lock left behind by a crashed writer is reaped after a brief grace window.
    writeFileSync(join(state, "side.json.lock"), "");
    const t0 = Date.now();
    await update(state, (side) => ({ ...side, hardware: "vaapi" }));
    assert.ok(Date.now() - t0 < 5_000, "reaped 0-byte lock promptly");
    assert.equal(cli("get", "--state", state, "hardware").stdout, "vaapi\n");
    rmSync(state, { recursive: true });
    assert.throws(() => update(state, (side) => side), /no side in/);
    assert.equal(existsSync(state), false);
  });

  test("take-over replaces and stops a previous helper, and move --owner refuses a superseded helper", async () => {
    const state = join(scratch, "takeover", "after");
    const first = start("verify-media.sh");
    const second = start("verify-media.sh");
    assert.equal(await claim(state, { run: "takeover", side: "after", worktree: scratch, memory: "6g", pid: first.pid }), true);
    assert.equal(owns(state, first.pid), true);
    assert.equal(owns(state, second.pid), false);
    const how = await takeOver(state, second.pid, 2_000);
    assert.equal(how, "terminated");
    assert.equal(await first.ended, "SIGTERM");
    assert.equal(owns(state, first.pid), false);
    assert.equal(owns(state, second.pid), true);
    await assert.rejects(move(state, "ready", undefined, { owner: first.pid }), /no longer owns/);
    assert.equal(read(state).phase, "removing");
    // Another helper cannot steal an active moving phase with `ifIdle`.
    const third = start("verify-media.sh");
    await assert.rejects(move(state, "upgrading", third.pid, { ifIdle: true }), /is busy \(removing\)/);
    // Once the side is idle (`ready` or `failed`), `ifIdle` succeeds and reports the previous phase.
    await move(state, "ready", undefined, { owner: second.pid });
    const upgraded = await move(state, "upgrading", third.pid, { ifIdle: true });
    assert.equal(upgraded.previousPhase, "ready");
    assert.equal(owns(state, third.pid), true);
  });

  test("reads a side that has a file per setting and no record", async () => {
    const state = join(scratch, "files", "before");
    mkdirSync(state, { recursive: true });
    assert.equal(read(state), null, "an empty folder is no side");
    const browser = start(`browser.mjs serve --state ${state} --base x`);
    for (const [name, text] of Object.entries({ port: "4100", ready: "1", "browser.pid": String(browser.pid), server_forward_pid: String(process.pid) })) {
      writeFileSync(join(state, name), `${text}\n`);
    }
    assert.equal(phaseOf(read(state)), "ready");
    assert.equal(read(state).worktreePath, null);
    assert.equal(cli("runs", "--state", state, "browser").status, 0);
    assert.equal(cli("runs", "--state", state, "serverForward").status, 1, "a pid that runs something else is not the forward");
    assert.equal(cli("stop", "--state", state, "browser").status, 0);
    assert.equal(await browser.ended, "SIGTERM");
  });
});

describe("whose worktree is gone", () => {
  test("only a path that names nothing, with no link on it", () => {
    assert.equal(worktreeGone(join(scratch, "never")), true);
    assert.equal(worktreeGone(scratch), false);
    assert.equal(worktreeGone("relative/never"), false);
    symlinkSync(join(scratch, "elsewhere"), join(scratch, "moved"));
    assert.equal(worktreeGone(join(scratch, "moved", "tree")), false);
    assert.equal(worktreeGone("/root/x/never"), false, "a folder nobody may look into proves nothing");
  });

  test("lists what prune may do about each side", async (t) => {
    const root = join(scratch, "runs");
    const repo = join(scratch, "repo");
    const git = (...args) => assert.equal(spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env: shellEnv() }).status, 0);
    mkdirSync(repo);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "x");
    git("worktree", "add", "-q", join(scratch, "Live_Tree"));
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const age = (folder) => {
      for (const name of readdirSync(folder)) utimesSync(join(folder, name), old, old);
      utimesSync(folder, old, old);
    };
    const at = (run, worktree) => claim(join(root, run, "after"), { run, side: "after", worktree, memory: "0" });
    const legacy = (run, files = { port: "1", ready: "1" }) => {
      const state = join(root, run, "after");
      mkdirSync(state, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(state, name), text);
      return state;
    };

    mkdirSync(join(scratch, "gone-tree"));
    await at("gone", join(scratch, "gone-tree"));
    await at("busy", join(scratch, "gone-tree"));
    rmSync(join(scratch, "gone-tree"), { recursive: true });
    const helper = start("verify-media.sh");
    await move(join(root, "busy", "after"), "removing", helper.pid);
    await at("here", repo);
    age(legacy("live-tree"));
    age(legacy("old"));
    legacy("fresh");
    const browser = start("browser.mjs");
    const running = legacy("running", { port: "1", ready: "1", metro_port: "8099", metro_pid: String(browser.pid) });
    age(running);
    age(legacy("broken", { "side.json": '{"version":1,"processes":null}' }));
    mkdirSync(join(root, "empty-old"));
    age(join(root, "empty-old"));
    mkdirSync(join(root, "empty-new"));
    mkdirSync(join(root, "Not A Run"));
    // One unreadable run directory is skipped without failing the rest of `sides()`.
    const locked = join(root, "locked-run");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    t.after(() => chmodSync(locked, 0o700));
    // A linked worktree moved with `git worktree move` (even to a new basename) stays kept.
    const movedFrom = join(scratch, "moved-from");
    const movedTo = join(scratch, "moved-renamed");
    git("worktree", "add", "-q", movedFrom);
    await at("moved-from", movedFrom);
    git("worktree", "move", movedFrom, movedTo);

    // As in a Git hook of another repository, which has no such worktrees.
    const hook = join(scratch, "hook");
    assert.equal(spawnSync("git", ["init", "-q", hook], { env: shellEnv() }).status, 0);
    process.env.GIT_DIR = join(hook, ".git");
    t.after(() => delete process.env.GIT_DIR);
    const found = Object.fromEntries(sides(root, repo).map(({ run, verdict }) => [run, verdict]));
    assert.deepEqual(found, {
      broken: "unknown", busy: "kept", "empty-old": "empty", fresh: "kept", gone: "abandoned", here: "kept", "live-tree": "kept", "moved-from": "kept", old: "unrecorded", running: "unrecorded",
    });
    git("worktree", "remove", "--force", movedTo);
    assert.equal(sides(root, repo).find(({ run }) => run === "moved-from")?.verdict, "abandoned");
    assert.deepEqual(sides(join(scratch, "no-runs"), repo), []);
  });
});
