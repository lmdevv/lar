/**
 * A cell's folders, and how the harness reads what the agent may have written there and removes
 * it. The agent can put anything in its read-write folders, links and pipes included, so the
 * harness opens nothing there that is not a plain file, never follows a link, and reads at most a
 * bounded size.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { CellDirs } from "./model.ts";
import { readSignIns, writeSignIns } from "./wire.ts";

/** Makes a cell's folders under `root`, which must not exist yet. */
export const makeCell = async (root: string): Promise<CellDirs> => {
  const cell: CellDirs = {
    root,
    bin: join(root, "bin"),
    lib: join(root, "lib"),
    etc: join(root, "etc"),
    work: join(root, "work"),
    home: join(root, "home"),
    config: join(root, "config"),
    log: join(root, "log"),
  };

  await mkdir(root, { recursive: false });
  await Promise.all(
    [cell.bin, cell.lib, cell.etc, cell.work, cell.home, cell.config, cell.log].map((dir) =>
      mkdir(dir),
    ),
  );

  return cell;
};

/** What reading a file the agent could write found: its text, or why it was not read. */
export type Untrusted = { readonly text: string } | { readonly problem: string };

/**
 * Reads a file the agent could have written: only a plain file, opened without following a link
 * and without blocking on a pipe, of at most `limit` bytes.
 */
export const readUntrusted = async (path: string, limit: number): Promise<Untrusted> => {
  const opened = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).then(
    (handle) => ({ handle }),
    (cause: unknown) => ({
      problem: `could not open it: ${cause instanceof Error ? cause.message : String(cause)}`,
    }),
  );

  if ("problem" in opened) return opened;

  const { handle } = opened;

  try {
    const info = await handle.stat();

    if (!info.isFile()) return { problem: "it is not a plain file" };

    if (info.size > limit)
      return { problem: `it holds ${String(info.size)} bytes, over ${String(limit)}` };

    return { text: await handle.readFile("utf8") };
  } finally {
    await handle.close();
  }
};

/**
 * Removes the file at `path`, relative to `root`, giving the owner back each folder on the way,
 * and only when each is a folder and not a link, so a link the agent made never sends the removal
 * outside the cell. The agent's processes have ended by then, so nothing changes the folders
 * between the check and the removal. A path it cannot follow is left to the removal of the tree.
 */
const removeSecret = (root: string, path: string): void => {
  const parts = path.split("/");
  let folder = root;

  try {
    for (const part of parts.slice(0, -1)) {
      folder = join(folder, part);

      if (!lstatSync(folder).isDirectory()) return;

      chmodSync(folder, 0o700);
    }

    unlinkSync(join(folder, parts.at(-1) ?? ""));
  } catch {
    return;
  }
};

/**
 * The steps that remove a tree: give the owner back every folder, then remove it all. Coreutils
 * walk a tree of any depth by folder handle, where a path to its bottom would pass the system's
 * longest, and neither command follows a link: `chmod -R` passes links over and `rm` removes the
 * link itself. `--one-file-system` keeps `rm` off anything mounted inside.
 */
const REMOVAL = [
  ["chmod", ["-R", "u+rwx", "--"]],
  ["rm", ["-rf", "--one-file-system", "--"]],
] as const;

/**
 * Removes a cell and everything in it, even folders the agent locked against its owner or nested
 * past the longest path. The sign-in copies at `secrets`, relative to the cell, go first and on
 * their own, so they go even when the rest cannot. It waits for the removal and never throws, so
 * an exiting process can call it too: it answers which folder it left and why, or null when
 * nothing is left.
 */
export const removeCell = (root: string, secrets: ReadonlyArray<string> = []): string | null => {
  for (const secret of secrets) removeSecret(root, secret);

  let why = "it is still there";

  for (const [command, args] of REMOVAL) {
    const ran = spawnSync(command, [...args, root], { encoding: "utf8" });

    if (ran.status !== 0) why = ran.error?.message ?? ran.stderr.trim();
  }

  return existsSync(root) ? `${root} is left on disk: ${why}` : null;
};

/**
 * When process `pid` started, in clock ticks after boot (`/proc/<pid>/stat`), or null when there
 * is no such process.
 */
const processStart = (pid: number): string | null => {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");

    // The command name, in parentheses, may hold spaces; the start time is the 20th field after it.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
};

/**
 * A run folder's name: the harness's process id and start time, so a later run can tell whether
 * that harness still runs, and a random part.
 */
export const runFolderName = (pid: number): string =>
  `${String(pid)}-${processStart(pid) ?? "0"}-${randomBytes(6).toString("hex")}`;

const RUN_FOLDER = /^(?<pid>\d+)-(?<start>\d+)-[\da-f]+$/u;

/**
 * Whether `path` names a file under a home without leaving it: relative, with no empty, `.`, or
 * `..` part.
 */
export const isHomePath = (path: string): boolean =>
  path !== "" &&
  !path.startsWith("/") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/**
 * Where a cell holds its copy of the sign-in file at `path` under a home, relative to the cell:
 * in `config` for a file under `.config`, since the jail shows the cell's `config` folder there,
 * and in `home` at the same place otherwise.
 */
export const signInCopyAt = (path: string): string => {
  const [first, ...rest] = path.split("/");

  return first === ".config" && rest.length > 0 ? join("config", ...rest) : join("home", path);
};

/** The file in a run's folder that names where its cells hold sign-in copies. */
const SIGN_INS = "sign-ins.json";

/**
 * Records in a run's folder, before any cell is made, where its agents' sign-in copies go under a
 * cell's home, so a later run that finds the folder left deletes them first. It writes the record
 * whole or not at all.
 */
export const recordSignIns = async (
  runDir: string,
  paths: ReadonlyArray<string>,
): Promise<void> => {
  const escaping = paths.find((path) => !isHomePath(path));

  if (escaping !== undefined) throw new Error(`${escaping} would escape a cell's home`);

  const draft = join(runDir, `${SIGN_INS}.draft`);

  await writeFile(draft, writeSignIns(paths), { mode: 0o600 });
  await rename(draft, join(runDir, SIGN_INS));
};

/** Where a run's cells hold sign-in copies, by its record, or none when it has no record to read. */
const recordedSignIns = (folder: string): ReadonlyArray<string> => {
  try {
    return readSignIns(readFileSync(join(folder, SIGN_INS), "utf8")).filter((path) =>
      isHomePath(path),
    );
  } catch {
    return [];
  }
};

/**
 * Where each cell of a run folder can hold a sign-in copy, relative to the folder, by the run's
 * record of its agents' sign-in paths.
 */
export const runSecrets = (folder: string): ReadonlyArray<string> => {
  const signIns = recordedSignIns(folder);

  try {
    return readdirSync(join(folder, "cells")).flatMap((cell) =>
      signIns.map((path) => join("cells", cell, signInCopyAt(path))),
    );
  } catch {
    return [];
  }
};

/** Whether the run folder named `name` belongs to a harness that is gone. */
const isLeft = (name: string): boolean => {
  const groups = RUN_FOLDER.exec(name)?.groups;

  return groups !== undefined && processStart(Number(groups["pid"])) !== groups["start"];
};

/** The run folders a run removed for harnesses that are gone, and what it could not remove. */
export interface Cleared {
  readonly removed: ReadonlyArray<string>;
  readonly left: ReadonlyArray<string>;
}

/**
 * The run folders under `scratch` whose harness is gone, such as one killed before it could remove
 * its own. A folder whose harness still runs, or whose name is not a run folder's, is not one.
 * Without `/proc` no run can tell a live harness from a gone one, so there are none.
 */
export const leftRunFolders = (scratch: string): ReadonlyArray<string> =>
  processStart(process.pid) === null || !existsSync(scratch)
    ? []
    : readdirSync(scratch)
        .filter((name) => isLeft(name))
        .toSorted()
        .map((name) => join(scratch, name));

/**
 * Removes `folders`, the run folders `leftRunFolders` found, each one's sign-in copies first, as
 * its record names them (`recordSignIns`). It
 * takes the list and does not look again, so a run that ends after the list was made keeps its
 * folder, and the keys it records, for the next start. It answers the folders it removed and what
 * it left.
 */
export const removeLeftRuns = (folders: ReadonlyArray<string>): Cleared => {
  const results = folders.map((folder) => ({
    folder,
    left: removeCell(folder, runSecrets(folder)),
  }));

  return {
    removed: results.flatMap((result) => (result.left === null ? [result.folder] : [])),
    left: results.flatMap((result) => (result.left === null ? [] : [result.left])),
  };
};
