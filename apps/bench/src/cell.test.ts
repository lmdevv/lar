import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  leftRunFolders,
  makeCell,
  readUntrusted,
  removeCell,
  removeLeftRuns,
  runFolderName,
} from "./cell.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bench-cell-"));
});

afterEach(() => {
  removeCell(dir);
});

describe("readUntrusted", () => {
  it("reads a plain file", async () => {
    await writeFile(join(dir, "log"), "one\n");

    expect(await readUntrusted(join(dir, "log"), 100)).toEqual({ text: "one\n" });
  });

  it("does not follow a link, even to a file it could read", async () => {
    await writeFile(join(dir, "secret"), "a secret of this machine");
    await symlink(join(dir, "secret"), join(dir, "log"));

    const read = await readUntrusted(join(dir, "log"), 100);

    expect("problem" in read ? read.problem : "").toMatch(/^could not open it/u);
  });

  it("does not block on a pipe", async () => {
    execFileSync("mkfifo", [join(dir, "log")]);

    expect(await readUntrusted(join(dir, "log"), 100)).toEqual({
      problem: "it is not a plain file",
    });
  });

  it("does not read a folder", async () => {
    await mkdir(join(dir, "log"));

    expect(await readUntrusted(join(dir, "log"), 100)).toEqual({
      problem: "it is not a plain file",
    });
  });

  it("does not read past its limit", async () => {
    await writeFile(join(dir, "log"), "x".repeat(101));

    expect(await readUntrusted(join(dir, "log"), 100)).toEqual({
      problem: "it holds 101 bytes, over 100",
    });
  });

  it("answers a missing file as a problem", async () => {
    const read = await readUntrusted(join(dir, "log"), 100);

    expect("problem" in read ? read.problem : "").toMatch(/^could not open it/u);
  });
});

describe("removeCell", () => {
  it("removes a cell even with folders the agent locked", async () => {
    const cell = await makeCell(join(dir, "cell"));

    await mkdir(join(cell.work, "a", "b"), { recursive: true });
    await writeFile(join(cell.work, "a", "b", "file"), "x");
    await writeFile(join(cell.home, "credentials.json"), "{}");
    await chmod(join(cell.work, "a", "b"), 0o000);
    await chmod(join(cell.work, "a"), 0o000);

    expect(removeCell(cell.root)).toBe(null);
    expect(existsSync(cell.root)).toBe(false);
  });

  it("leaves what a link in the cell points to", async () => {
    const cell = await makeCell(join(dir, "cell"));
    const outside = join(dir, "outside");

    await mkdir(outside, { mode: 0o500 });
    await symlink(outside, join(cell.work, "link"));

    expect(removeCell(cell.root)).toBe(null);
    expect(existsSync(outside)).toBe(true);
  });

  it("removes a tree deeper than a path can name, locked at the bottom", async () => {
    const cell = await makeCell(join(dir, "cell"));
    const name = "d".repeat(49);

    // Built from the bottom up by moving each level into a new parent, so no path here is long.
    mkdirSync(join(dir, "tree"));
    writeFileSync(join(dir, "tree", "file"), "x");

    for (let level = 0; level < 1200; level += 1) {
      mkdirSync(join(dir, "parent"));
      renameSync(join(dir, "tree"), join(dir, "parent", name));
      renameSync(join(dir, "parent"), join(dir, "tree"));
    }

    await rename(join(dir, "tree"), join(cell.work, "deep"));
    await chmod(join(cell.work, "deep"), 0o000);

    expect(removeCell(cell.root)).toBe(null);
    expect(existsSync(cell.root)).toBe(false);
  });

  it("removes the credential copy first, even in a folder the agent locked, and says which folder it left", async () => {
    const cell = await makeCell(join(dir, "cell"));

    await mkdir(join(cell.home, ".claude"));
    await writeFile(join(cell.home, ".claude", ".credentials.json"), "{}");
    await chmod(cell.home, 0o000);

    const left = await withFailingRm(() =>
      removeCell(cell.root, ["home/.claude/.credentials.json"]),
    );

    expect(left).toBe(`${cell.root} is left on disk: rm: cannot remove`);
    expect(existsSync(join(cell.home, ".claude", ".credentials.json"))).toBe(false);
  });

  it("never follows a linked folder to a credential outside the cell", async () => {
    const cell = await makeCell(join(dir, "cell"));
    const outside = join(dir, "outside");

    await mkdir(outside);
    await writeFile(join(outside, ".credentials.json"), "this machine's own");
    await symlink(outside, join(cell.home, ".claude"));

    expect(removeCell(cell.root, ["home/.claude/.credentials.json"])).toBe(null);
    expect(await readFile(join(outside, ".credentials.json"), "utf8")).toBe("this machine's own");
    expect(existsSync(cell.root)).toBe(false);
  });
});

/** A run folder under `scratch` named `name`, with a cell holding a credential copy in a locked home. */
const leftRun = async (scratch: string, name: string): Promise<string> => {
  const folder = join(scratch, name);

  await mkdir(join(folder, "cells"), { recursive: true });

  const cell = await makeCell(join(folder, "cells", "001"));

  await mkdir(join(cell.home, ".claude"));
  await writeFile(join(cell.home, ".claude", ".credentials.json"), "{}");
  await chmod(cell.home, 0o000);

  return folder;
};

/** A process that is gone: started, killed, and reaped. */
const killedChild = async (): Promise<number> => {
  const child = spawn("sleep", ["30"]);

  await once(child, "spawn");
  child.kill("SIGKILL");
  await once(child, "exit");

  return child.pid ?? 0;
};

describe("removeLeftRuns", () => {
  it("removes the folders of runs whose harness is gone, and keeps a live run's", async () => {
    const scratch = join(dir, "scratch");
    const child = spawn("sleep", ["30"]);

    await once(child, "spawn");

    const killed = await leftRun(scratch, runFolderName(child.pid ?? 0));
    const live = await leftRun(scratch, runFolderName(process.pid));
    // The same process id, started at another time: a process that took over a killed run's id.
    const reused = await leftRun(scratch, `${String(process.pid)}-1-0a1b2c`);
    const other = join(scratch, "not-a-run");

    await mkdir(other);
    child.kill("SIGKILL");
    await once(child, "exit");

    expect(removeLeftRuns(leftRunFolders(scratch))).toEqual({
      removed: [killed, reused].toSorted(),
      left: [],
    });
    expect(existsSync(killed)).toBe(false);
    expect(existsSync(reused)).toBe(false);
    expect(existsSync(join(live, "cells", "001"))).toBe(true);
    expect(existsSync(other)).toBe(true);
    removeCell(live);
  });

  it("keeps the folder of a run that ended after the list was made", async () => {
    const scratch = join(dir, "scratch");
    const early = await leftRun(scratch, `${String(await killedChild())}-1-0a1b2c`);
    const listed = leftRunFolders(scratch);
    const late = await leftRun(scratch, `${String(await killedChild())}-1-0d1e2f`);

    expect(removeLeftRuns(listed)).toEqual({ removed: [early], left: [] });
    expect(existsSync(join(late, "cells", "001"))).toBe(true);
    removeCell(late);
  });

  it("removes a left run's credential copies even when the rest stays, and says what stayed", async () => {
    const scratch = join(dir, "scratch");
    const pid = await killedChild();
    const killed = await leftRun(scratch, `${String(pid)}-1-0a1b2c`);

    const cleared = await withFailingRm(() => removeLeftRuns(leftRunFolders(scratch)));

    expect(cleared.removed).toEqual([]);
    expect(cleared.left).toEqual([`${killed} is left on disk: rm: cannot remove`]);
    expect(existsSync(join(killed, "cells", "001", "home", ".claude", ".credentials.json"))).toBe(
      false,
    );
  });
});

/** Runs `remove` with an `rm` on `PATH` that removes nothing, and answers what it returned. */
const withFailingRm = async <A>(remove: () => A): Promise<A> => {
  const fakeBin = join(dir, "fake-bin");
  const before = process.env["PATH"];

  await mkdir(fakeBin);
  await writeFile(join(fakeBin, "rm"), "#!/bin/sh\necho 'rm: cannot remove' >&2\nexit 1\n", {
    mode: 0o755,
  });
  process.env["PATH"] = [fakeBin, before ?? ""].join(delimiter);

  try {
    return remove();
  } finally {
    process.env["PATH"] = before;
  }
};
