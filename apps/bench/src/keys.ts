/**
 * The API keys lanes make for agents, recorded in the run's folder, outside every cell, from when
 * a lane made each until it was revoked. A run that ends with a key still live keeps its record
 * when it removes its folder, and a run killed outright leaves the folder whole, so the next run's
 * start revokes the key before it removes that folder.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { removeCell, runSecrets } from "./cell.ts";
import { inOrder } from "./in-order.ts";
import type { Access, Person } from "./model.ts";
import { messageOf } from "./settle.ts";
import { readLaneKey, writeLaneKey } from "./wire.ts";

/** The folder in a run's folder that holds the records of its keys still live. */
export const KEYS = "keys";

/** A key a lane made: the stack it is on, whose it is, and its id. */
export interface LaneKey {
  readonly stack: string;
  readonly person: Person;
  readonly keyId: string;
}

/** A key id the run can name a file by; the server makes ids of letters and digits. */
const RECORDABLE_ID = /^[A-Za-z0-9_-]{1,128}$/u;

const recordOf = (runDir: string, keyId: string): string => {
  if (!RECORDABLE_ID.test(keyId)) throw new Error(`The run cannot record the key id ${keyId}`);

  return join(runDir, KEYS, `${keyId}.json`);
};

/** Records a key the lane made, in `runDir`, until `forgetKey`. */
export const recordKey = async (runDir: string, key: LaneKey): Promise<void> => {
  await mkdir(join(runDir, KEYS), { recursive: true, mode: 0o700 });
  await writeFile(recordOf(runDir, key.keyId), writeLaneKey(key), { mode: 0o600 });
};

const forgetKey = async (runDir: string, keyId: string): Promise<void> => {
  await rm(recordOf(runDir, keyId), { force: true });
};

/** A record in a run's folder: its key, or why it could not be read. */
type Recorded = { readonly key: LaneKey } | { readonly problem: string };

/** The records of the keys `runDir` holds, in name order. */
const recordedKeys = (runDir: string): ReadonlyArray<Recorded> => {
  const folder = join(runDir, KEYS);

  if (!existsSync(folder)) return [];

  return readdirSync(folder)
    .toSorted()
    .map((name) => {
      try {
        return { key: readLaneKey(readFileSync(join(folder, name), "utf8")) };
      } catch (cause) {
        return { problem: `${join(folder, name)} is not a key record: ${messageOf(cause)}` };
      }
    });
};

/** What the start's sweep did with the keys runs that are gone left. */
export interface Swept {
  readonly revoked: ReadonlyArray<LaneKey>;
  /** Why the run must not start, naming the key; null when every key went. */
  readonly failed: string | null;
}

/**
 * Revokes, with `revoke`, each key the folders of runs that are gone recorded, and forgets each
 * once it is gone. It stops at the first key it cannot revoke, and says why, naming the key: a
 * record it cannot read, a key on another stack than this run's `stack`, or a revoke that fails.
 */
export const revokeLeftKeys = async (
  folders: ReadonlyArray<string>,
  stack: string,
  revoke: (key: LaneKey) => Promise<void>,
): Promise<Swept> => {
  const revoked: Array<LaneKey> = [];
  let failed: string | null = null;

  const records = folders.flatMap((folder) =>
    recordedKeys(folder).map((record) => ({ folder, record })),
  );

  await inOrder(records, async ({ folder, record }) => {
    if (failed !== null) return;

    if ("problem" in record) {
      failed = record.problem;

      return;
    }

    const { key } = record;
    const named = `${key.person}'s API key ${key.keyId}, which a run that is gone left in ${folder}`;

    if (key.stack !== stack) {
      failed = `${named}, is on ${key.stack}, not this run's stack: revoke it there, or delete that folder once that stack is gone`;

      return;
    }

    const problem = await revoke(key).then(
      () => null,
      (cause: unknown) => messageOf(cause),
    );

    if (problem !== null) {
      failed = `could not revoke ${named}: ${problem}`;

      return;
    }

    await forgetKey(folder, key.keyId);
    revoked.push(key);
  });

  return { revoked, failed };
};

/**
 * Ends a cell's sign-in with the lane's `release`, then forgets the keys it revoked. A release
 * that fails keeps their records, so the next run's start revokes them, and answers why the run
 * must stop, naming the keys still live; a release that works answers null.
 */
export const endSignIn = async (
  runDir: string,
  access: Access,
  person: Person,
): Promise<string | null> => {
  const failed = await access.release().then(
    () => null,
    (cause: unknown) => messageOf(cause),
  );

  if (failed === null) {
    await Promise.all(access.laneKeys.map(async (keyId) => forgetKey(runDir, keyId)));

    return null;
  }

  const live = access.laneKeys.map((keyId) => `${person}'s API key ${keyId}`).join(", ");

  return live === ""
    ? `Could not end the agent's sign-in: ${failed}`
    : `Could not end the agent's sign-in: ${failed}; the next run's start revokes ${live}`;
};

/** What removing a run's folder left: a folder it could not remove, and the keys still live. */
export interface RunFolderRemoved {
  readonly left: string | null;
  readonly liveKeys: ReadonlyArray<LaneKey>;
}

/**
 * Removes a run's folder, the sign-in copies its record names first (`runSecrets`), and never
 * throws, so an exiting process can call it. While the folder records keys still live, it keeps
 * those records and removes everything else, so the next run's start revokes the keys.
 */
export const removeRunFolder = (runDir: string): RunFolderRemoved => {
  const secrets = runSecrets(runDir);

  const records = (() => {
    try {
      return recordedKeys(runDir);
    } catch (cause) {
      return [{ problem: messageOf(cause) }];
    }
  })();

  if (records.length === 0) return { left: removeCell(runDir, secrets), liveKeys: [] };

  const liveKeys = records.flatMap((record) => ("key" in record ? [record.key] : []));

  const left = readdirSync(runDir)
    .filter((entry) => entry !== KEYS)
    .flatMap((entry) => {
      const inside = secrets.flatMap((secret) =>
        secret.startsWith(`${entry}/`) ? [secret.slice(entry.length + 1)] : [],
      );

      const kept = removeCell(join(runDir, entry), inside);

      return kept === null ? [] : [kept];
    });

  return { left: left.length === 0 ? null : left.join("; "), liveKeys };
};
