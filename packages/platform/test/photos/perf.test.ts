import type { FunctionReturnType } from "convex/server";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import { inOrder } from "../../convex/core/lib/inOrder";
import { TAKEN_MIN, monthsUntil } from "../../convex/photos/fit";
import { monthOf } from "../../convex/photos/months";
import { logMark, usageSince } from "../admin";
import { member, sharedAdmin } from "../devices";
import { allPages } from "../pages";
import { importGrants } from "../probe";
import { importRows, newestScheduledRuns } from "../rows";
import { unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, makeLibrary, makeVault, removeAccount, timelinePage } from "./seed";
import type { TimelinePage } from "./seed";

const stack = coreStackFromEnvFile();

const PHOTOS = 20_000;

/** Ten years of photos: one about every four hours. */
const APART_MS = (10 * 365 * 24 * 60 * 60 * 1000) / PHOTOS;

const NEWEST = Date.UTC(2025, 11, 31);

const PLACES = 16;

/** Calls of each kind, each its own, since a call made again answers from the query cache. */
const CALLS = 10;

/** Convex's limits on one call (ADR 0013). */
const CALL_READS_MAX = 32_000;

const CALL_BYTES_MAX = 16 * 1024 * 1024;

const median = (values: ReadonlyArray<number>): number =>
  values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? Number.NaN;

/** Runs `call` `CALLS` times, prints what it read and how long it took, and answers the most. */
const measure = async (
  core: CoreStack,
  label: string,
  callable: typeof api.photos.timeline.page | typeof api.photos.timeline.months,
  call: (
    n: number,
  ) => Promise<TimelinePage | FunctionReturnType<typeof api.photos.timeline.months>>,
) => {
  const mark = await logMark(core);

  const times = await inOrder(
    Array.from({ length: CALLS }, (_, n) => n),
    async (n) => {
      const started = performance.now();

      await call(n);

      return performance.now() - started;
    },
  );

  const usage = await usageSince(core, mark, callable, 1);
  const reads = Math.max(...usage.map((one) => one.reads));
  const bytes = Math.max(...usage.map((one) => one.bytes));

  process.stdout.write(
    `${label}: ${reads} documents, ${(bytes / 1024).toFixed(0)} KiB, ` +
      `${(median(usage.map((one) => one.seconds)) * 1000).toFixed(0)} ms of code, ` +
      `first ${(times[0] ?? Number.NaN).toFixed(0)} ms, p50 ${median(times).toFixed(0)} ms, ${usage.length} runs\n`,
  );

  return { reads, bytes, runs: usage.length };
};

const spreadOut = (bytes: number) =>
  Array.from({ length: PHOTOS }, (_, n) => ({
    name: `IMG_${n}.HEIC`,
    takenAt: Math.trunc(NEWEST - n * APART_MS),
    bytes,
  }));

const DeletionStep = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    args: Schema.Array(Schema.Struct({ deletionId: Schema.optionalKey(Schema.String) })),
    scheduledTime: Schema.Finite,
    completedTime: Schema.optionalKey(Schema.Finite),
  }),
);

/** How long each step of an account's cleanup took, in milliseconds, first to last. */
const batchesOf = (deletionId: string): ReadonlyArray<number> =>
  newestScheduledRuns(PHOTOS / 100 + 100)
    .flatMap((line) => {
      const { args, scheduledTime, completedTime } = Schema.decodeSync(DeletionStep)(line);

      return args[0]?.deletionId === deletionId && completedTime !== undefined
        ? [{ scheduledTime, took: completedTime - scheduledTime }]
        : [];
    })
    .toSorted((one, other) => one.scheduledTime - other.scheduledTime)
    .map(({ took }) => took);

describe.skipIf(stack === undefined)("a timeline's cost", { timeout: 300_000 }, () => {
  it(`stays a page's, and a row a month, in a vault of ${PHOTOS} photos`, async () => {
    if (stack === undefined) return;
    const who = await member(stack, "photos-perf");
    const vaultId = await makeVault(stack, who.userId);
    const { client } = who.signedIn;
    const started = performance.now();

    await addPhotos(stack, vaultId, spreadOut(3_000_000));

    process.stdout.write(
      `seeded ${PHOTOS} photos in ${((performance.now() - started) / 1000).toFixed(1)} s\n`,
    );

    const months = await measure(stack, "months", api.photos.timeline.months, () =>
      client.query(api.photos.timeline.months, { shelf: "timeline" }),
    );

    const counted = await client.query(api.photos.timeline.months, { shelf: "timeline" });

    expect(counted.reduce((sum, month) => sum + month.count, 0)).toBe(PHOTOS);
    expect(months.reads).toBeLessThan(counted.length + 40);

    const page = (cursor: string | null) => (n: number) =>
      timelinePage(who.signedIn, {}, { numItems: 200 - n, cursor });

    const first = await measure(stack, "first page of 200", api.photos.timeline.page, page(null));

    const deep = await measure(
      stack,
      "page of 200 after 15,000",
      api.photos.timeline.page,
      page(`${Math.trunc(NEWEST - 15_000 * APART_MS)}|0`),
    );

    const july = await measure(stack, "page of one month", api.photos.timeline.page, (n) =>
      timelinePage(who.signedIn, { month: "2020-07" }, { numItems: 200 - n, cursor: null }),
    );

    for (const { reads } of [first, deep, july]) expect(reads).toBeLessThan(460);

    const every = await allPages((options) => timelinePage(who.signedIn, {}, options), 200);

    expect(new Set(every.flatMap((one) => one.page.map((photo) => photo.id))).size).toBe(PHOTOS);
  });

  it(`deletes a vault of ${PHOTOS} photos in batches that cost the same however many are left`, async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await member(stack, "photos-purge-perf");

    await addPhotos(stack, await makeVault(stack, who.userId), spreadOut(3_000_000));

    const started = performance.now();
    const { deletionId } = await removeAccount(admin, who);
    const took = batchesOf(deletionId);
    const early = median(took.slice(20, 60));
    const late = median(took.slice(-60, -20));

    process.stdout.write(
      `deleted ${PHOTOS} photos in ${((performance.now() - started) / 1000).toFixed(1)} s: ` +
        `${took.length} batches, p50 ${early.toFixed(0)} ms early and ${late.toFixed(0)} ms late\n`,
    );

    expect(took.length).toBeLessThan(PHOTOS / 100 + 40);
    expect(early).toBeLessThan(4 * late);
  });

  it("stays within one call when 16 places each hold every month there is", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await member(stack, "photos-widest");
    const vaultId = await makeVault(stack, who.userId);

    const libraries = await inOrder(
      Array.from({ length: PLACES - 1 }, (_, n) => n),
      async (n) => makeLibrary(stack, admin, `Widest ${n} ${unique()}`),
    );

    importGrants("view", [who.userId], libraries);

    const places = [vaultId, ...libraries];
    const first = new Date(TAKEN_MIN);

    const months = Array.from({ length: monthsUntil(Date.now()) }, (_, n) =>
      monthOf(Date.UTC(first.getUTCFullYear(), n, 1)),
    );

    // The rows a photo in every month would leave, by hand: 24,000 photos take minutes to add.
    importRows(
      "photoMonths",
      places.flatMap((place) =>
        months.map((month) => ({ place, shelf: "timeline" as const, month, count: 1 })),
      ),
    );

    await inOrder(places, async (place) =>
      addPhotos(
        stack,
        place,
        Array.from({ length: 220 }, (_, n) => ({
          name: `IMG_${n}.HEIC`,
          takenAt: Math.trunc(NEWEST - n * APART_MS),
        })),
      ),
    );

    const { client } = who.signedIn;

    const listed = await measure(
      stack,
      "months of 16 full places",
      api.photos.timeline.months,
      () => client.query(api.photos.timeline.months, { shelf: "timeline" }),
    );

    const page = await measure(
      stack,
      "first page of 200 from 16 places",
      api.photos.timeline.page,
      (n) => timelinePage(who.signedIn, {}, { numItems: 200 - n, cursor: null }),
    );

    expect(await client.query(api.photos.timeline.months, { shelf: "timeline" })).toHaveLength(
      months.length,
    );

    for (const { reads, bytes } of [listed, page]) {
      expect(reads).toBeLessThan(CALL_READS_MAX);
      expect(bytes).toBeLessThan(CALL_BYTES_MAX);
    }
  });
});
