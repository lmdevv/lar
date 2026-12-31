#!/usr/bin/env node
// Owns `side.json`, the record of one side of a run: where it stands in its life, which worktree
// started it, what it may use, and the processes that belong to it. Every write replaces the file
// whole, by a rename, under a lock, so a reader never sees half a record and two writers never lose
// each other's change. verify-media.sh calls it.
//
//   side-state.mjs claim --state DIR --run R --side S --worktree DIR --memory LIMIT --pid N
//   side-state.mjs exists|phase --state DIR
//   side-state.mjs get --state DIR hardware|memoryLimit|worktreePath
//   side-state.mjs owns --state DIR --pid N                  exit 0 when pid N is the side's helper
//   side-state.mjs move --state DIR PHASE [--pid N] [--owner N] [--if-idle]  the helper at pid N works on the side
//   side-state.mjs take-over --state DIR --pid N [--grace SECONDS]  stop any other helper and mark removing
//   side-state.mjs set-hardware --state DIR none|qsv|vaapi
//   side-state.mjs record --state DIR NAME --pid N --cmd TEXT [--group]
//   side-state.mjs runs --state DIR NAME                     exit 0 when it runs, 1 when it doesn't
//   side-state.mjs stop --state DIR NAME [--grace SECONDS]
//   side-state.mjs sides --root DIR --repo DIR               every side under DIR, one a line
//   side-state.mjs gone PATH [--repo DIR --run R]            exit 0 when the worktree is deleted
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { recordOf, runs, startOf, stop } from "./process-owner.mjs";

/** @typedef {import("./process-owner.mjs").ProcessRecord} ProcessRecord */

/**
 * A side's life: `up` starts it, `upgrade` and `hardware` recreate its container, and `down`
 * removes it. `failed` is a side whose last move did not finish, which only `down` clears.
 */
export const PHASES = ["starting", "ready", "upgrading", "failed", "removing"];
/** The phases a helper is at work in. One whose helper is gone never finishes. */
const MOVING = new Set(["starting", "upgrading", "removing"]);
export const SIDES = ["after", "before"];

/**
 * @typedef {object} Side
 * @property {string} run
 * @property {"after" | "before"} side
 * @property {string} phase One of PHASES.
 * @property {string | null} worktreePath The checkout that started it; null when nothing says.
 * @property {string | null} hardware HARDWARE_ACCELERATION; null for the service's own default.
 * @property {string | null} memoryLimit The container's memory limit; `0` for none, null when unknown.
 * @property {Record<string, ProcessRecord>} processes `helper`, `browser`, `metro`,
 *   `metroForward`, and `serverForward`, each while it runs.
 */

const manifestOf = (state) => join(state, "side.json");

const textOf = (state, name) => {
  try {
    return readFileSync(join(state, name), "utf8").trim();
  } catch {
    return "";
  }
};

/**
 * The side whose folder holds a file per setting and no `side.json`, as a checkout without this
 * module starts one. Its pids carry no start time, so `runs` goes by their command alone, and
 * nothing says which worktree it belongs to.
 * @returns {Side | null}
 */
const fromFiles = (state) => {
  if (!["up.pid", "port", "image", "compose.env"].some((name) => existsSync(join(state, name)))) return null;
  const processes = {};
  const add = (name, file, cmdMatch, group = false) => {
    const pid = Number(textOf(state, file));
    if (Number.isInteger(pid) && pid > 1) processes[name] = { pid, ...(group ? { pgid: pid } : {}), startedAt: null, cmdMatch };
  };
  const forward = (port) => `-R ${port}:127.0.0.1:${port}`;
  add("helper", "up.pid", "verify-media.sh");
  add("browser", "browser.pid", `browser.mjs serve --state ${state} `);
  add("metro", "metro_pid", `--port ${textOf(state, "metro_port")}`, true);
  add("metroForward", "forward_pid", forward(textOf(state, "metro_port")));
  add("serverForward", "server_forward_pid", forward(textOf(state, "port")));
  return {
    run: basename(dirname(state)),
    side: basename(state),
    phase: textOf(state, "ready") === "" ? "starting" : "ready",
    worktreePath: null,
    hardware: textOf(state, "hardware") || null,
    memoryLimit: null,
    processes,
  };
};

/** @returns {Side | null} The side in `state`, or null when there is none. */
export const read = (state) => {
  let text;
  try {
    text = readFileSync(manifestOf(state), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return fromFiles(state);
    throw error;
  }
  const side = JSON.parse(text);
  if (!PHASES.includes(side.phase) || typeof side.processes !== "object" || side.processes === null) throw new Error(`${manifestOf(state)} is not a side's record`);
  return side;
};

/** The phase as it stands: one that a helper was moving out of is `failed` once the helper is gone. */
export const phaseOf = (side) => {
  if (!MOVING.has(side.phase)) return side.phase;
  return side.processes.helper !== undefined && runs(side.processes.helper) ? side.phase : "failed";
};

const write = (state, side) => {
  const partial = `${manifestOf(state)}.${process.pid}`;
  writeFileSync(partial, `${JSON.stringify(side, null, 2)}\n`);
  renameSync(partial, manifestOf(state));
};

const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

/** Linked worktree's Git admin directory (`<repo>/.git/worktrees/<id>`), or null for any other folder. */
const linkedGitDir = (worktree) => {
  const result = spawnSync("git", ["-C", worktree, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], {
    encoding: "utf8",
    env: gitEnv(),
  });
  if (result.status !== 0) return null;
  const [gitDir, commonDir] = result.stdout.trim().split("\n");
  if (!gitDir || !commonDir || gitDir === commonDir || !existsSync(join(gitDir, "gitdir"))) return null;
  return gitDir;
};

/** Acquires `target` atomically with our pid already written, so a crashed writer never leaves an empty lock. */
const tryAcquire = (target) => {
  const ticket = `${target}.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(ticket, String(process.pid));
  try {
    linkSync(ticket, target);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(ticket, { force: true });
  }
};

/** Whether a lock file belongs to no live process, or was left empty/corrupt long enough to be abandoned. */
const staleLock = (target) => {
  let stat;
  let text;
  try {
    stat = statSync(target);
    text = readFileSync(target, "utf8").trim();
  } catch {
    return false;
  }
  const holder = Number(text);
  if (Number.isInteger(holder) && holder > 0) return startOf(holder) === null;
  return Date.now() - stat.mtimeMs >= 500;
};

/** Runs `change` as the only writer of the side's record. A lock whose holder is gone is taken over. */
const alone = async (state, change) => {
  const lock = `${manifestOf(state)}.lock`;
  const reap = `${lock}.reap`;
  const reapStale = () => {
    if (!tryAcquire(reap)) {
      if (staleLock(reap)) rmSync(reap, { force: true });
      return;
    }
    try {
      if (staleLock(lock)) rmSync(lock, { force: true });
    } finally {
      rmSync(reap, { force: true });
    }
  };
  for (const deadline = Date.now() + 30_000; ; await sleep(20)) {
    if (tryAcquire(lock)) break;
    if (staleLock(lock)) reapStale();
    if (Date.now() > deadline) {
      const holder = Number(textOf(state, basename(lock)));
      throw new Error(`${lock} is held by process ${holder}`);
    }
  }
  try {
    return change();
  } finally {
    rmSync(lock, { force: true });
  }
};

/** Replaces the side's record with what `change` makes of it. A side that was removed stays so. */
export const update = (state, change) => {
  if (!existsSync(state)) throw new Error(`no side in ${state}`);
  return alone(state, () => {
    const side = read(state);
    if (side === null) throw new Error(`no side in ${state}`);
    const next = change(side);
    write(state, next);
    return next;
  });
};

/** Takes a side's folder for a new side, or answers false when the folder is there already. */
export const claim = async (state, { run, side, worktree, memory, pid }) => {
  const helper = pid === undefined ? null : await recordOf({ pid, cmdMatch: "verify-media.sh" });
  const worktreePath = realpathSync(worktree);
  const worktreeGitDir = linkedGitDir(worktreePath);
  mkdirSync(dirname(state), { recursive: true });
  try {
    mkdirSync(state);
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  write(state, {
    run,
    side,
    phase: "starting",
    worktreePath,
    ...(worktreeGitDir === null ? {} : { worktreeGitDir }),
    hardware: null,
    memoryLimit: memory,
    processes: helper === null ? {} : { helper },
  });
  return true;
};

/** Whether `pid` is the recorded helper currently working on `state`. */
export const owns = (state, pid) => {
  const side = read(state);
  const helper = side?.processes.helper;
  if (helper === undefined || helper.pid !== pid) return false;
  const startedAt = startOf(pid);
  return startedAt !== null && (helper.startedAt === null || helper.startedAt === startedAt);
};

/**
 * Moves the side to `phase`, with the helper at `pid` doing the work.
 * - `owner`: refuses unless `owner` still holds the side.
 * - `ifIdle`: refuses while another live helper is moving the side (`starting`, `upgrading`, `removing`).
 */
export const move = async (state, phase, pid, { owner, ifIdle = false } = {}) => {
  if (!PHASES.includes(phase)) throw new Error(`a side's phase is ${PHASES.join(", ")}, not ${phase}`);
  const helper = pid === undefined ? null : await recordOf({ pid, cmdMatch: "verify-media.sh" });
  let previousPhase = null;
  const next = await update(state, (side) => {
    previousPhase = phaseOf(side);
    if (ifIdle && MOVING.has(previousPhase) && side.processes.helper?.pid !== pid) {
      throw new Error(`the ${side.side} side is busy (${previousPhase}); wait for it to finish, or run \`down --side ${side.side}\``);
    }
    if (owner !== undefined && side.processes.helper?.pid !== owner) throw new Error(`process ${owner} no longer owns ${state}`);
    const { helper: _, ...processes } = side.processes;
    return { ...side, phase, processes: helper === null || !MOVING.has(phase) ? processes : { ...processes, helper } };
  });
  return { ...next, previousPhase };
};

/**
 * Claims `state` for removal by `pid`, replacing its helper atomically, then stops any previous
 * helper so an earlier `up` or `recreate` finishes and exits before removal continues.
 */
export const takeOver = async (state, pid, graceMs = 15_000) => {
  if (!existsSync(state)) return "gone";
  const me = pid === undefined ? null : await recordOf({ pid, cmdMatch: "verify-media.sh" });
  let previous;
  await alone(state, () => {
    const side = read(state);
    if (side === null) return;
    previous = side.processes.helper;
    const { helper: _, ...processes } = side.processes;
    write(state, { ...side, phase: "removing", processes: me === null ? processes : { ...processes, helper: me } });
  });
  if (previous !== undefined && previous.pid !== pid) return stop(previous, { graceMs });
  return "gone";
};

const record = async (state, name, wanted) => {
  const made = await recordOf(wanted);
  if (made !== null) await update(state, (side) => ({ ...side, processes: { ...side.processes, [name]: made } }));
  return made !== null;
};

const stopNamed = async (state, name, graceMs) => {
  const known = read(state)?.processes[name];
  if (known === undefined) return "gone";
  const how = await stop(known, { graceMs });
  await update(state, (side) => {
    // Another command may have started the next one by now; that record stays.
    if (side.processes[name]?.pid !== known.pid) return side;
    const { [name]: _, ...processes } = side.processes;
    return { ...side, processes };
  });
  return how;
};

/** Whether `path` itself is certainly deleted, with no symlink on it. */
const pathGone = (path) => {
  if (!isAbsolute(path)) return false;
  try {
    statSync(path);
    return false;
  } catch (error) {
    if (error.code !== "ENOENT") return false;
  }
  for (let at = path; at !== dirname(at); at = dirname(at)) {
    try {
      if (lstatSync(at).isSymbolicLink()) return false;
    } catch (error) {
      if (error.code !== "ENOENT") return false;
    }
  }
  return true;
};

/**
 * Whether the worktree at `path` is certainly deleted. Only the answer "no such file" counts: a
 * folder this user can't look into proves nothing, and neither does a path with a symbolic link on
 * it, which stands for something that was moved. When `gitDir` records a linked worktree's admin
 * folder, a worktree moved with `git worktree move` still points to its new checkout there.
 */
export const worktreeGone = (path, { gitDir = null } = {}) => {
  if (!pathGone(path)) return false;
  if (typeof gitDir === "string" && isAbsolute(gitDir)) {
    try {
      const target = readFileSync(join(gitDir, "gitdir"), "utf8").trim();
      if (target && !pathGone(dirname(resolve(gitDir, target)))) return false;
    } catch {
      // Admin dir is gone or unreadable; fall back to `path` alone.
    }
  }
  return true;
};

/** The run a checkout's folder names, as verify-media.sh's `slug` makes it. */
const slugOf = (name) => Buffer.from(name).toString("latin1").toLowerCase().replaceAll(/[^a-z0-9]/gu, "-").replace(/^-+/u, "").replace(/-+$/u, "");

const worktreeRuns = (repo) => {
  // A Git hook's GIT_DIR and GIT_INDEX_FILE win over `-C`.
  const listed = spawnSync("git", ["-C", repo, "worktree", "list", "--porcelain", "-z"], { encoding: "utf8", env: gitEnv() });
  if (listed.status !== 0) throw new Error(`could not list the worktrees of ${repo}: ${listed.stderr}`);
  return new Set(
    listed.stdout
      .split("\0")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .filter((path) => !worktreeGone(path))
      .map((path) => slugOf(basename(path))),
  );
};

/** How long a folder that names no worktree must lie untouched before it counts as left behind. */
const LEFT_MS = 24 * 60 * 60 * 1000;

const untouched = (folder) =>
  [folder, ...readdirSync(folder).map((name) => join(folder, name))].every((path) => Date.now() - lstatSync(path).mtimeMs > LEFT_MS);

const verdictOf = (state, run, side, live) => {
  const busy = MOVING.has(phaseOf(side));
  if (side.worktreePath !== null) {
    return !busy && !live.has(run) && worktreeGone(side.worktreePath, { gitDir: side.worktreeGitDir ?? null }) ? "abandoned" : "kept";
  }
  if (busy || live.has(run) || !untouched(state)) return "kept";
  return Object.values(side.processes).some((known) => runs(known)) ? "unknown" : "unrecorded";
};

/**
 * Every side under `root`, with what `prune` may do about it:
 * - `abandoned`: the worktree it records is deleted (and not moved).
 * - `kept`: its worktree exists, a helper is at work on it, or it records no worktree and either one
 *   of `repo`'s is named for its run or something in it changed within a day.
 * - `unrecorded`: it records no worktree, nothing above keeps it, and none of its processes runs.
 *   Only Docker can still hold something of it.
 * - `unknown`: as `unrecorded`, with a process running, or a record this module can't read.
 * - `empty`: a run's folder with nothing in it for a day, whose side is empty text.
 */
export const sides = (root, repo) => {
  if (!existsSync(root)) return [];
  const live = worktreeRuns(repo);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && slugOf(entry.name) === entry.name)
    .flatMap(({ name: run }) => {
      const runDir = join(root, run);
      let held;
      try {
        held = readdirSync(runDir);
      } catch {
        return [];
      }
      if (held.length === 0) {
        try {
          return live.has(run) || !untouched(runDir) ? [] : [{ run, side: "", verdict: "empty" }];
        } catch {
          return [];
        }
      }
      return SIDES.filter((side) => held.includes(side)).flatMap((name) => {
        const state = join(runDir, name);
        let side;
        try {
          side = read(state);
        } catch {
          return [{ run, side: name, verdict: "unknown" }];
        }
        if (side === null) return [];
        try {
          return [{ run, side: name, verdict: verdictOf(state, run, side, live) }];
        } catch {
          return [{ run, side: name, verdict: "unknown" }];
        }
      });
    });
};

async function main() {
  const { values: flags, positionals } = parseArgs({
    strict: true,
    allowPositionals: true,
    options: {
      state: { type: "string" },
      root: { type: "string" },
      repo: { type: "string" },
      run: { type: "string" },
      side: { type: "string" },
      worktree: { type: "string" },
      memory: { type: "string" },
      pid: { type: "string" },
      owner: { type: "string" },
      "if-idle": { type: "boolean", default: false },
      cmd: { type: "string" },
      group: { type: "boolean", default: false },
      grace: { type: "string", default: "10" },
    },
  });
  const [command, name] = positionals;
  const { state } = flags;
  const pid = flags.pid === undefined ? undefined : Number(flags.pid);
  const owner = flags.owner === undefined ? undefined : Number(flags.owner);
  const answer = (yes) => (process.exitCode = yes ? 0 : 1);
  const side = () => read(state) ?? {};

  const commands = {
    claim: async () => answer(await claim(state, { ...flags, pid })),
    exists: () => answer(read(state) !== null),
    owns: () => answer(owns(state, pid)),
    phase: () => {
      const found = read(state);
      if (found !== null) console.log(phaseOf(found));
    },
    get: () => console.log(side()[name] ?? ""),
    move: async () => {
      const moved = await move(state, name, pid, { owner, ifIdle: flags["if-idle"] });
      if (flags["if-idle"]) console.log(moved.previousPhase);
    },
    "take-over": () => takeOver(state, pid, Number(flags.grace) * 1000),
    "set-hardware": () => update(state, (found) => ({ ...found, hardware: name })),
    record: async () => answer(await record(state, name, { pid, cmdMatch: flags.cmd, group: flags.group })),
    runs: () => {
      const known = side().processes?.[name];
      answer(known !== undefined && runs(known));
    },
    stop: () => stopNamed(state, name, Number(flags.grace) * 1000),
    sides: () => {
      for (const found of sides(flags.root, flags.repo)) console.log([found.run, found.verdict, found.side].join("\t"));
    },
    gone: () => {
      const live = flags.repo && flags.run ? worktreeRuns(flags.repo).has(flags.run) : false;
      answer(!live && worktreeGone(name));
    },
  };
  if (!Object.hasOwn(commands, command ?? "")) throw new Error(`no command ${command ?? ""}`);
  await commands[command]();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(`side-state: ${error.message}`);
    process.exit(2);
  });
}
