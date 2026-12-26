import { Schema } from "effect";
import type { FunctionArgs } from "convex/server";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { runFunction } from "../admin";
import { member, sharedAdmin } from "../devices";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, leftOf, makeLibrary, makeVault, tallyOf, timelinePage, walkOf } from "./seed";
import type { PlaceId } from "./seed";

const stack = coreStackFromEnvFile();

const july = (count: number) => [{ month: "2024-07", count }];

type Change = FunctionArgs<typeof internal.photos.probe.replay>["calls"][number][number];

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

const START = Date.UTC(2023, 10, 20);

/** Dates mostly in the same few months, with some a broken clock writes. */
const date = fc.oneof(
  { weight: 8, arbitrary: fc.integer({ min: START, max: START + 4 * MONTH_MS }) },
  { weight: 1, arbitrary: fc.constantFrom(0, -1e15, 9e15, START + 0.5, Infinity, -Infinity) },
);

const at = fc.nat({ max: 30 });

const change: fc.Arbitrary<Change> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("add" as const),
      takenAt: date,
      bytes: fc.nat({ max: 5_000_000_000 }),
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constantFrom(
        "archive" as const,
        "unarchive" as const,
        "trash" as const,
        "restore" as const,
        "find" as const,
        "purge" as const,
        "delete" as const,
      ),
      at,
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("retake" as const), at, takenAt: date }) },
);

/** What each call of `movePhotos` changes together, call after call. */
const calls = fc.array(fc.array(change, { maxLength: 8 }), { minLength: 1, maxLength: 12 });

const replay = (
  core: CoreStack,
  place: PlaceId,
  made: ReadonlyArray<ReadonlyArray<Change>>,
): Promise<null> =>
  runFunction(
    core,
    internal.photos.probe.replay,
    { place, calls: made.map((changes) => [...changes]) },
    Schema.Null,
  );

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered this one as a `users` id.
const isUserId = (value: unknown): value is Id<"users"> => Schema.is(Schema.String)(value);

/** The vault of an account of its own, a service's, since making one costs no password. */
const freshVault = async (core: CoreStack): Promise<PlaceId> =>
  makeVault(
    core,
    await runFunction(
      core,
      internal.core.accounts.host.createService,
      { name: `vault ${unique()}` },
      Schema.declare(isUserId),
    ),
  );

describe.skipIf(stack === undefined)("a place's counts", { timeout: 120_000 }, () => {
  it("equal its photos after any changes to a vault", async () => {
    if (stack === undefined) return;

    await fc.assert(
      fc.asyncProperty(calls, async (made) => {
        const vaultId = await freshVault(stack);

        await replay(stack, vaultId, made);

        const { kept, counted } = await tallyOf(stack, vaultId);

        expect(kept).toEqual(counted);
      }),
      { numRuns: 100 },
    );
  });

  it("equal its photos after any changes to a library, its item count included", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    await fc.assert(
      fc.asyncProperty(calls, async (made) => {
        const libraryId = await makeLibrary(stack, admin, `Counts ${unique()}`);

        await replay(stack, libraryId, made);

        const { kept, counted } = await tallyOf(stack, libraryId);

        expect(kept).toEqual(counted);
      }),
      { numRuns: 50 },
    );
  });

  it("lead a purge past every photo on a shelf once, however many it takes at a time", async () => {
    if (stack === undefined) return;

    await fc.assert(
      fc.asyncProperty(calls, fc.integer({ min: 1, max: 9 }), async (made, count) => {
        const vaultId = await freshVault(stack);

        await replay(stack, vaultId, made);

        const { walked, shelved } = await walkOf(stack, vaultId, count);

        expect(walked).toEqual(shelved);
      }),
      { numRuns: 60 },
    );
  });

  it("follow a photo from the timeline to the archive, the trash, and back", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "shelves");
    const vaultId = await makeVault(stack, owner.userId);

    const added = await addPhotos(stack, vaultId, [
      { name: "a", takenAt: Date.UTC(2024, 6, 1) },
      { name: "b", takenAt: Date.UTC(2024, 6, 2) },
      { name: "c", takenAt: Date.UTC(2023, 0, 1) },
    ]);

    const { client } = owner.signedIn;
    const [a, b] = added;

    if (a === undefined || b === undefined) throw new Error("the vault took no photos");

    const shelves = async () => {
      const [timeline, archive, trash] = await Promise.all(
        (["timeline", "archive", "trash"] as const).map(async (shelf) =>
          client.query(api.photos.timeline.months, { shelf }),
        ),
      );

      return { timeline, archive, trash };
    };

    const january = { month: "2023-01", count: 1 };

    expect(await shelves()).toEqual({
      timeline: [...july(2), january],
      archive: [],
      trash: [],
    });

    await client.mutation(api.photos.assets.archive, { photoIds: [a], archived: true });
    await client.mutation(api.photos.assets.trash, { photoIds: [a, b] });

    expect(await shelves()).toEqual({ timeline: [january], archive: [], trash: july(2) });
    expect(
      await refusal(
        client.mutation(api.photos.assets.archive, { photoIds: [a, b], archived: true }),
      ),
    ).toBe("conflict");

    await client.mutation(api.photos.assets.restore, { photoIds: [a, b] });

    expect(await shelves()).toEqual({
      timeline: [...july(1), january],
      archive: july(1),
      trash: [],
    });
    expect((await timelinePage(owner.signedIn, { shelf: "archive" })).page).toMatchObject([
      { id: a },
    ]);

    // Doing it again changes nothing, and neither does taking what was never archived out.
    await client.mutation(api.photos.assets.restore, { photoIds: [a, b] });
    await client.mutation(api.photos.assets.archive, { photoIds: [a, b], archived: false });

    expect(await shelves()).toEqual({
      timeline: [...july(2), january],
      archive: [],
      trash: [],
    });
    expect(await client.query(api.photos.vault.get, {})).toEqual({ id: vaultId, bytes: 3000 });
  });

  it("answer what they moved, and take from the one shelf they are asked to", async () => {
    if (stack === undefined) return;

    const owner = await member(stack, "shelf-answers");
    const vaultId = await makeVault(stack, owner.userId);
    const { client } = owner.signedIn;

    const [a, b, c] = await addPhotos(
      stack,
      vaultId,
      ["a", "b", "c"].map((name) => ({ name, takenAt: Date.UTC(2024, 6, 1) })),
    );

    if (a === undefined || b === undefined || c === undefined) throw new Error("three photos");

    const { archive, restore, trash } = api.photos.assets;
    const all = [a, b, c];

    expect(await client.mutation(archive, { photoIds: [a], archived: true })).toEqual([
      { id: a, shelf: "archive" },
    ]);
    // One archived already, and one put in the trash already, are not counted as moved.
    expect(await client.mutation(archive, { photoIds: [a, b], archived: true })).toEqual([
      { id: b, shelf: "archive" },
    ]);
    expect(await client.mutation(archive, { photoIds: all, archived: false })).toEqual([
      { id: a, shelf: "timeline" },
      { id: b, shelf: "timeline" },
    ]);
    await client.mutation(archive, { photoIds: [b], archived: true });
    await client.mutation(trash, { photoIds: [a] });
    expect(await client.mutation(trash, { photoIds: all })).toEqual([
      { id: b, shelf: "trash" },
      { id: c, shelf: "trash" },
    ]);

    const restored = await client.mutation(restore, { photoIds: all });

    expect(restored).toEqual([
      { id: a, shelf: "timeline" },
      { id: b, shelf: "archive" },
      { id: c, shelf: "timeline" },
    ]);

    // One archived since it was restored stays there when the restore is taken back.
    await client.mutation(archive, { photoIds: [a], archived: true });
    expect(await client.mutation(trash, { photoIds: [a, c], from: "timeline" })).toEqual([
      { id: c, shelf: "trash" },
    ]);
    expect(await client.mutation(trash, { photoIds: [b], from: "archive" })).toEqual([
      { id: b, shelf: "trash" },
    ]);
    expect(await client.mutation(trash, { photoIds: [b], from: "archive" })).toEqual([]);

    const archived = await timelinePage(owner.signedIn, { shelf: "archive" });

    expect(archived.page.map(({ id }) => id)).toEqual([a]);
  });

  it("change for a whole selection or for none of it", async () => {
    if (stack === undefined) return;

    const [owner, other] = await Promise.all([
      member(stack, "selection"),
      member(stack, "selection-other"),
    ]);

    const [vaultId, otherVaultId] = await Promise.all([
      makeVault(stack, owner.userId),
      makeVault(stack, other.userId),
    ]);

    const mine = await addPhotos(
      stack,
      vaultId,
      Array.from({ length: 201 }, (_, n) => ({ name: `${n}`, takenAt: START + n })),
    );

    const theirs = await addPhotos(stack, otherVaultId, [{ name: "theirs", takenAt: START }]);
    const { client } = owner.signedIn;

    const trash = (photoIds: ReadonlyArray<Id<"photos">>) =>
      refusal(client.mutation(api.photos.assets.trash, { photoIds: [...photoIds] }));

    expect(
      await Promise.all([
        trash([]),
        trash(mine),
        trash([...mine.slice(0, 2), ...mine.slice(0, 1)]),
        trash([...mine.slice(0, 5), ...theirs]),
      ]),
    ).toEqual(["invalid_args", "invalid_args", "invalid_args", "not_found"]);
    expect(await client.query(api.photos.timeline.months, { shelf: "trash" })).toEqual([]);

    expect(await trash(mine.slice(0, 200))).toBe("accepted");

    const { kept, counted } = await tallyOf(stack, vaultId);

    expect(kept).toEqual(counted);
    expect((await timelinePage(owner.signedIn)).page).toHaveLength(1);
    expect((await leftOf(stack, vaultId, owner.userId)).photos).toBe(true);
  });
});
