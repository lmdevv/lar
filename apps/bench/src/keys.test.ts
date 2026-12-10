import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { recordSignIns } from "./cell.ts";
import { endSignIn, KEYS, recordKey, removeRunFolder, revokeLeftKeys } from "./keys.ts";
import type { LaneKey } from "./keys.ts";
import type { Access, AgentRun } from "./model.ts";

const STACK = "http://localhost:40959";

const aikos: LaneKey = { stack: STACK, person: "aiko", keyId: "key1" };

const sams: LaneKey = { stack: STACK, person: "sam", keyId: "key2" };

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bench-keys-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A run folder a killed run left, with its keys recorded. */
const leftRun = async (name: string, keys: ReadonlyArray<LaneKey>): Promise<string> => {
  const folder = join(dir, name);

  await mkdir(join(folder, "cells", "001", "home"), { recursive: true });
  await Promise.all(keys.map(async (key) => recordKey(folder, key)));

  return folder;
};

const recorded = async (folder: string): Promise<ReadonlyArray<string>> =>
  existsSync(join(folder, KEYS)) ? (await readdir(join(folder, KEYS))).toSorted() : [];

describe("revokeLeftKeys", () => {
  it("revokes each key the runs that are gone left, and forgets it", async () => {
    const first = await leftRun("1-1-aa", [aikos]);
    const second = await leftRun("2-1-bb", [sams]);
    const revoked: Array<LaneKey> = [];

    const swept = await revokeLeftKeys([first, second], STACK, async (key) => {
      revoked.push(key);
    });

    expect(swept).toEqual({ revoked: [aikos, sams], failed: null });
    expect(revoked).toEqual([aikos, sams]);
    expect(await recorded(first)).toEqual([]);
    expect(await recorded(second)).toEqual([]);
  });

  it("stops at a key it cannot revoke, naming it and whose it is, and keeps its record", async () => {
    const folder = await leftRun("1-1-aa", [aikos]);

    const swept = await revokeLeftKeys([folder], STACK, () =>
      Promise.reject(new Error("the stack is unreachable")),
    );

    expect(swept.revoked).toEqual([]);
    expect(swept.failed).toContain("aiko's API key key1");
    expect(swept.failed).toContain("the stack is unreachable");
    expect(await recorded(folder)).toEqual(["key1.json"]);
  });

  it("does not take a key on another stack for this run's, and names that stack", async () => {
    const folder = await leftRun("1-1-aa", [{ ...aikos, stack: "http://localhost:1" }]);
    const revoked: Array<LaneKey> = [];

    const swept = await revokeLeftKeys([folder], STACK, async (key) => {
      revoked.push(key);
    });

    expect(revoked).toEqual([]);
    expect(swept.failed).toContain("aiko's API key key1");
    expect(swept.failed).toContain("http://localhost:1");
    expect(await recorded(folder)).toEqual(["key1.json"]);
  });

  it("stops at a record it cannot read", async () => {
    const folder = await leftRun("1-1-aa", []);

    await mkdir(join(folder, KEYS));
    await writeFile(join(folder, KEYS, "key3.json"), "not a key");

    const swept = await revokeLeftKeys([folder], STACK, () => Promise.resolve());

    expect(swept.failed).toContain("key3.json");
  });

  it("revokes nothing for a run that recorded no key", async () => {
    const folder = await leftRun("1-1-aa", []);

    expect(await revokeLeftKeys([folder], STACK, () => Promise.reject(new Error("no")))).toEqual({
      revoked: [],
      failed: null,
    });
  });
});

/** The lane's side of a cell, with a release that fails as `fails` says. */
const accessWith = (laneKeys: ReadonlyArray<string>, fails: string | null): Access => ({
  env: {},
  path: [],
  skills: [],
  mcpServers: {},
  laneKeys,
  calls: (_run: AgentRun) => Promise.resolve({ calls: [], problems: [] }),
  release: () => (fails === null ? Promise.resolve() : Promise.reject(new Error(fails))),
});

describe("endSignIn", () => {
  it("forgets the keys a release revoked", async () => {
    await recordKey(dir, aikos);

    expect(await endSignIn(dir, accessWith(["key1"], null), "aiko")).toBeNull();
    expect(await recorded(dir)).toEqual([]);
  });

  it("stops the run when the release fails, naming the key still live, and keeps its record", async () => {
    await recordKey(dir, aikos);

    const stop = await endSignIn(
      dir,
      accessWith(["key1"], "Could not revoke aiko's API key key1: exit 1"),
      "aiko",
    );

    expect(stop).toContain("Could not revoke aiko's API key key1: exit 1");
    expect(stop).toContain("the next run's start revokes aiko's API key key1");
    expect(await recorded(dir)).toEqual(["key1.json"]);
  });

  it("stops the run when a release with no key fails", async () => {
    expect(await endSignIn(dir, accessWith([], "Could not end sam's session"), "sam")).toContain(
      "Could not end sam's session",
    );
  });
});

describe("removeRunFolder", () => {
  it("removes the whole folder when no key is live", async () => {
    const folder = await leftRun("1-1-aa", []);

    expect(removeRunFolder(folder)).toEqual({ left: null, liveKeys: [] });
    expect(existsSync(folder)).toBe(false);
  });

  it("keeps the records of keys still live and removes the rest, sign-in copies first", async () => {
    const folder = await leftRun("1-1-aa", [aikos]);

    await recordSignIns(folder, ["auth.json"]);
    await writeFile(join(folder, "cells", "001", "home", "auth.json"), "a sign-in");

    expect(removeRunFolder(folder)).toEqual({ left: null, liveKeys: [aikos] });
    expect(await readdir(folder)).toEqual([KEYS]);
    expect(await recorded(folder)).toEqual(["key1.json"]);
  });
});
