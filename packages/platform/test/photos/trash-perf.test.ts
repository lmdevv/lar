import { Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { logMark, patchByHand, runFunction, usageSince } from "../admin";
import { member } from "../devices";
import { coreStackFromEnvFile } from "../stack-env";
import { addPhotos, makeVault, tallyOf } from "./seed";
import {
  DAY_MS,
  clockNow,
  countAll,
  firstBatch,
  ownsClock,
  startRun,
  trash,
  trashDaysAgo,
} from "./trashing";
import { storedOf } from "./worker";

const stack = coreStackFromEnvFile();

const PHOTOS = 10_000;

const JULY = Date.UTC(2024, 6, 1);

/** Index ranges one call may read (ADR 0013), each of which reads a document or more here. */
const CALL_READS_MAX = 4096;

const photosFrom = (count: number) =>
  Array.from({ length: count }, (_, n) => ({
    name: `IMG_${n}.HEIC`,
    takenAt: JULY + n * 60 * 60 * 1000,
  }));

describe.skipIf(stack === undefined)("a trash's cost", { timeout: 600_000 }, () => {
  ownsClock(stack);

  beforeAll(async () => {
    if (stack === undefined) return;
    await countAll(stack);
  });

  it(`is a batch's for each of ${PHOTOS} photos, and each vault has its own`, async () => {
    if (stack === undefined) return;
    const [full, small] = await Promise.all([member(stack, "full"), member(stack, "small")]);

    const [fullVault, smallVault] = await Promise.all([
      makeVault(stack, full.userId),
      makeVault(stack, small.userId),
    ]);

    const [photos, few] = await Promise.all([
      addPhotos(stack, fullVault, photosFrom(PHOTOS)),
      addPhotos(stack, smallVault, photosFrom(1)),
    ]);

    await trash(full, photos);

    const { lived } = await clockNow(stack);

    // As the 200 of one command are: all put there at one time.
    await inOrder(
      Array.from({ length: PHOTOS / 200 }, (_, n) => n),
      async (n) =>
        patchByHand(stack, "photos", photos.slice(n * 200, (n + 1) * 200), {
          trashedAt: lived - 40 * DAY_MS + n * 1000,
        }),
    );
    await trashDaysAgo(stack, small, few, 40);

    const mark = await logMark(stack);

    // The run's batches of these two vaults alone: other suites leave old trash in many, and the log
    // does not say whose a batch was.
    const run = await startRun(stack);

    await Promise.all(
      [fullVault, smallVault].map((vaultId) =>
        runFunction(stack, internal.photos.trash.purge, firstBatch(vaultId, run), Schema.Null),
      ),
    );

    const isGone = async (photoIds: ReadonlyArray<Id<"photos">>) =>
      (await storedOf(stack, photoIds)).every((photo) => photo === null);

    // The batches go from the photos trashed last to the first.
    await expect
      .poll(async () => (await isGone(few)) && isGone(photos.slice(0, 200)), {
        timeout: 240_000,
        interval: 500,
      })
      .toBe(true);

    const calls = await usageSince(stack, mark, internal.photos.trash.purge, PHOTOS / 100);
    // The last batch of a vault only finds that nothing is left.
    const usage = calls.filter(({ writes }) => writes > 0);
    const reads = Math.max(...usage.map((one) => one.reads));
    const writes = Math.max(...usage.map((one) => one.writes));
    const writeBytes = Math.max(...usage.map((one) => one.writeBytes));

    process.stdout.write(
      `deleted ${PHOTOS} photos in ${usage.length} batches: at most ${reads} documents, ` +
        `${writes} writes, ${(writeBytes / 1024).toFixed(0)} KiB written\n`,
    );

    expect(reads).toBeLessThan(CALL_READS_MAX);
    expect(usage.length).toBeGreaterThanOrEqual(PHOTOS / 100);
    expect(usage.length).toBeLessThan(PHOTOS / 100 + 60);
    expect((await tallyOf(stack, fullVault)).kept).toEqual({ months: [], bytes: 0, items: null });
    expect(await full.signedIn.client.mutation(api.photos.trash.empty, { confirm: true })).toEqual({
      photos: 0,
    });
  });
});
