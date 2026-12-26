import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { deleteByHand, insertByHand, patchByHand, runFunction } from "../admin";
import { member, sharedAdmin } from "../devices";
import { seedLibrary, share } from "../probe";
import { failureOf, refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, leftOf, makeLibrary, makeVault, removeAccount, tallyOf, walkOf } from "./seed";

const stack = coreStackFromEnvFile();

const HOUR_MS = 60 * 60 * 1000;

const JULY = Date.UTC(2024, 6, 1);

const NOTHING = {
  place: false,
  vault: false,
  photos: false,
  uploads: false,
  months: false,
  bytes: false,
  grants: false,
  favorites: false,
  albums: false,
  entries: false,
};

const photosFrom = (count: number, from = JULY) =>
  Array.from({ length: count }, (_, n) => ({ name: `p${n}`, takenAt: from + n * HOUR_MS }));

const shelfOf = (core: CoreStack, photoId: Id<"photos">) =>
  runFunction(core, internal.photos.probe.shelfOf, { photoId }, Schema.NullOr(Schema.String));

const purgePage = (core: CoreStack, libraryId: Id<"libraries">, cursor: string | null) =>
  runFunction(
    core,
    internal.photos.probe.purgePage,
    { libraryId, cursor },
    Schema.Struct({ cursor: Schema.NullOr(Schema.String), more: Schema.Boolean }),
  );

/** Runs a library's purge from `cursor` to its end, a page at a time. */
const purgeFrom = async (
  core: CoreStack,
  libraryId: Id<"libraries">,
  cursor: string | null,
): Promise<void> => {
  const next = await purgePage(core, libraryId, cursor);

  if (next.more) await purgeFrom(core, libraryId, next.cursor);
};

/** Whether a person still holds a grant of their own on anything. */
const grantsLeft = (core: CoreStack, userId: Id<"users">) =>
  runFunction(core, internal.photos.probe.holdsGrant, { userId }, Schema.Boolean);

/** Favorites of `photoId` more than one purge batch deletes. */
const favoredByMany = async (
  core: CoreStack,
  userId: Id<"users">,
  photoId: Id<"photos">,
): Promise<void> =>
  insertByHand(
    core,
    "photoFavorites",
    Array.from({ length: 50 }, () => ({ userId, photoId, takenAt: JULY, tie: "by hand" })),
  );

describe.skipIf(stack === undefined)("deleting photos", { timeout: 180_000 }, () => {
  it("deletes a vault with its owner's account, over many batches, and gives it to nobody", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    const [who, other] = await Promise.all([
      member(stack, "vault-deleted"),
      member(stack, "vault-kept"),
    ]);

    const [vaultId, otherVaultId, libraryId] = await Promise.all([
      makeVault(stack, who.userId),
      makeVault(stack, other.userId),
      makeLibrary(stack, admin, `Kept ${unique()}`),
    ]);

    const mine = await addPhotos(stack, vaultId, photosFrom(650));

    const [theirs, shared] = await Promise.all([
      addPhotos(stack, otherVaultId, photosFrom(3)),
      addPhotos(stack, libraryId, photosFrom(120)),
    ]);

    await share(admin, libraryId, { kind: "user", userId: who.userId }, "view");

    const { client } = who.signedIn;

    await client.mutation(api.photos.assets.archive, {
      photoIds: mine.slice(0, 150),
      archived: true,
    });
    await client.mutation(api.photos.assets.trash, { photoIds: mine.slice(100, 250) });
    await client.mutation(api.photos.assets.favorite, {
      photoIds: [...mine.slice(300, 350), ...shared],
      favorite: true,
    });
    await other.signedIn.client.mutation(api.photos.assets.favorite, {
      photoIds: [...theirs],
      favorite: true,
    });

    const [favored] = mine;

    if (favored === undefined) throw new Error("no photo");

    // Grants no command can make, which must not hand the vault to anyone either.
    await favoredByMany(stack, admin.userId, favored);
    await insertByHand(stack, "grants", [
      {
        resourceType: "photoVault",
        resourceId: vaultId,
        principal: other.userId,
        level: "manage",
      },
      { resourceType: "photoVault", resourceId: vaultId, principal: "household", level: "view" },
    ]);

    await removeAccount(admin, who);

    expect(await leftOf(stack, vaultId, who.userId)).toEqual(NOTHING);
    expect(await shelfOf(stack, favored)).toBeNull();
    expect(
      await refusal(
        other.signedIn.client.query(api.photos.timeline.months, {
          shelf: "timeline",
          place: vaultId,
        }),
      ),
    ).toBe("not_found");

    const { kept, counted } = await tallyOf(stack, otherVaultId);

    expect(kept).toEqual(counted);
    expect(kept.bytes).toBe(3000);
    expect((await tallyOf(stack, libraryId)).kept.items).toBe(120);
    expect(await leftOf(stack, otherVaultId, other.userId)).toMatchObject({
      place: true,
      photos: true,
      favorites: true,
    });
  });

  it("tells an admin the same of an account with a full vault, an empty one, and none", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    const [full, empty, none] = await Promise.all([
      member(stack, "cleaned-full"),
      member(stack, "cleaned-empty"),
      member(stack, "cleaned-none"),
    ]);

    const [vaultId] = await Promise.all([
      makeVault(stack, full.userId),
      makeVault(stack, empty.userId),
    ]);

    const photos = await addPhotos(stack, vaultId, photosFrom(437));

    await full.signedIn.client.mutation(api.photos.assets.favorite, {
      photoIds: photos.slice(0, 150),
      favorite: true,
    });

    // A grant no command makes, on a vault that is not theirs.
    await insertByHand(stack, "grants", [
      { resourceType: "photoVault", resourceId: vaultId, principal: empty.userId, level: "view" },
    ]);

    const [ofEmpty, ofFull, ofNone] = await inOrder([empty, full, none], async (who) =>
      removeAccount(admin, who),
    );

    expect(await leftOf(stack, vaultId, full.userId)).toEqual(NOTHING);
    expect([ofFull?.cleaned, ofEmpty?.cleaned]).toEqual([ofNone?.cleaned, ofNone?.cleaned]);
  });

  it("leaves another person's vault alone when a deleted account holds a grant on it", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    const [who, stray] = await Promise.all([
      member(stack, "stray-owner"),
      member(stack, "stray-holder"),
    ]);

    const vaultId = await makeVault(stack, who.userId);

    await addPhotos(stack, vaultId, photosFrom(120));
    await insertByHand(stack, "grants", [
      { resourceType: "photoVault", resourceId: vaultId, principal: stray.userId, level: "manage" },
    ]);

    await removeAccount(admin, stray);

    const { client } = who.signedIn;

    expect(await client.query(api.photos.vault.get, {})).toEqual({ id: vaultId, bytes: 120_000 });
    expect(await client.query(api.photos.timeline.months, { shelf: "timeline" })).toEqual([
      { month: "2024-07", count: 120 },
    ]);
    expect(await grantsLeft(stack, stray.userId)).toBe(false);
  });

  it("refuses photos for a place that is gone, and a vault for a person who is", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await member(stack, "gone");
    const vaultId = await makeVault(stack, who.userId);
    const libraryId = await makeLibrary(stack, admin, `Gone ${unique()}`);

    await addPhotos(stack, vaultId, photosFrom(1));
    await admin.signedIn.client.mutation(api.core.libraries.remove, { libraryId });
    await removeAccount(admin, who);

    const [vault, library, owner] = await Promise.all([
      failureOf(addPhotos(stack, vaultId, photosFrom(2))),
      failureOf(addPhotos(stack, libraryId, photosFrom(2))),
      failureOf(makeVault(stack, who.userId)),
    ]);

    expect(vault).toEqual({
      code: "not_found",
      message: "The vault, library, or folder these photos were for is gone",
    });
    expect(library).toEqual(vault);
    expect(owner).toEqual({
      code: "not_found",
      message: "The person this vault was for has no account now",
    });
    expect(await leftOf(stack, vaultId, who.userId)).toEqual(NOTHING);
    expect(await leftOf(stack, libraryId, who.userId)).toEqual(NOTHING);
  });

  it("deletes a lost folder's photos from every month and shelf, and keeps the others", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const libraryId = await makeLibrary(stack, admin, `Folders ${unique()}`);

    // Two folders in turn, three photos a day apart in each of 200 months.
    await addPhotos(
      stack,
      libraryId,
      Array.from({ length: 600 }, (_, n) => ({
        name: `${n % 2 === 0 ? "kept" : "lost"}/p${n}`,
        takenAt: Date.UTC(2005, Math.floor(n / 3), 1 + (n % 3)),
      })),
    );
    await runFunction(
      stack,
      internal.photos.probe.replay,
      {
        place: libraryId,
        calls: [Array.from({ length: 200 }, (_, n) => ({ kind: "find" as const, at: n * 3 }))],
      },
      Schema.Null,
    );
    await runFunction(
      stack,
      internal.movies.probe.setFolders,
      { libraryId, folders: [`/probe/${libraryId}/kept`] },
      Schema.Null,
    );

    const photosIn = async () => {
      const { kept, counted } = await tallyOf(stack, libraryId);

      expect(kept).toEqual(counted);

      return kept.months.reduce((sum, month) => sum + month.count, 0);
    };

    expect(await photosIn()).toBe(600);

    await runFunction(stack, internal.core.scans.purgeLibrary, { libraryId }, Schema.Null);

    await expect.poll(photosIn, { timeout: 30_000, interval: 200 }).toBe(300);
  });

  it("lets no photo of a dropped folder slip behind a purge that is under way", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const libraryId = await makeLibrary(stack, admin, `Overtaken ${unique()}`);

    // Two folders in turn, 30 photos a month.
    const photos = await addPhotos(
      stack,
      libraryId,
      Array.from({ length: 300 }, (_, n) => ({
        name: `${n % 2 === 0 ? "kept" : "lost"}/p${n}`,
        takenAt: Date.UTC(2020, Math.floor(n / 30), 1 + (n % 28)),
      })),
    );

    await runFunction(
      stack,
      internal.movies.probe.setFolders,
      { libraryId, folders: [`/probe/${libraryId}/kept`] },
      Schema.Null,
    );

    const first = await purgePage(stack, libraryId, null);
    const [kept, lost] = [photos[290], photos[291]];

    if (kept === undefined || lost === undefined) throw new Error("no photos");

    // Both ways behind the purge: an earlier date, and the shelf that comes before the timeline.
    const redate = (photoId: Id<"photos">) =>
      refusal(
        runFunction(
          stack,
          internal.photos.probe.retake,
          { photoId, takenAt: Date.UTC(2019, 0, 1) },
          Schema.Null,
        ),
      );

    const { shelved } = await walkOf(stack, libraryId, 100);

    const lose = (photoId: Id<"photos">) =>
      refusal(
        runFunction(
          stack,
          internal.photos.probe.replay,
          { place: libraryId, calls: [[{ kind: "find", at: shelved.indexOf(photoId) }]] },
          Schema.Null,
        ),
      );

    expect(first.more).toBe(true);
    expect([await redate(lost), await lose(lost)]).toEqual(["not_found", "not_found"]);
    expect([await lose(kept), await redate(kept)]).toEqual(["accepted", "accepted"]);

    await purgeFrom(stack, libraryId, first.cursor);

    const left = await walkOf(stack, libraryId, 100);
    const tally = await tallyOf(stack, libraryId);

    expect(left.walked.toSorted()).toEqual(photos.filter((_, n) => n % 2 === 0).toSorted());
    expect(tally.kept).toEqual(tally.counted);
  });

  it("empties a removed library whose photo changed its date under the purge", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const libraryId = await makeLibrary(stack, admin, `Emptied ${unique()}`);
    const photos = await addPhotos(stack, libraryId, photosFrom(300));
    const [last] = photos.slice(-1);

    if (last === undefined) throw new Error("no photo");

    // Gone, with no purge scheduled, so the pages here are the only ones.
    await deleteByHand(stack, "libraries", [libraryId]);

    const first = await purgePage(stack, libraryId, null);

    expect(
      await refusal(
        runFunction(
          stack,
          internal.photos.probe.retake,
          { photoId: last, takenAt: JULY - 1 },
          Schema.Null,
        ),
      ),
    ).toBe("not_found");

    // No command can do it now, so by hand: earlier in the month its count is in.
    await patchByHand(stack, "photos", [last], { takenAt: JULY });
    await purgeFrom(stack, libraryId, first.cursor);

    expect(await leftOf(stack, libraryId, admin.userId)).toMatchObject({
      photos: false,
      months: false,
    });
  });

  it("refuses photos for a library of another kind", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    const { libraryId } = await seedLibrary(stack, admin, {
      name: `Films ${unique()}`,
      kind: "movies",
      items: [],
    });

    expect(await refusal(addPhotos(stack, libraryId, photosFrom(1)))).toContain(
      "is a library of movies",
    );
    expect((await leftOf(stack, libraryId, admin.userId)).photos).toBe(false);
  });

  it("deletes a vault whose owner's grant is already gone", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await member(stack, "vault-ungranted");
    const vaultId = await makeVault(stack, who.userId);

    await addPhotos(stack, vaultId, photosFrom(230));
    await runFunction(stack, internal.photos.probe.ungrant, { vaultId }, Schema.Null);

    await removeAccount(admin, who);

    expect(await leftOf(stack, vaultId, who.userId)).toEqual(NOTHING);
  });

  it("deletes a removed library's photos, counts, and favorites", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await member(stack, "library-removed");
    const libraryId = await makeLibrary(stack, admin, `Removed ${unique()}`);
    const photos = await addPhotos(stack, libraryId, photosFrom(350));
    const [favored] = photos;

    if (favored === undefined) throw new Error("no photo");

    await share(admin, libraryId, { kind: "user", userId: who.userId }, "view");
    await who.signedIn.client.mutation(api.photos.assets.favorite, {
      photoIds: photos.slice(100, 300),
      favorite: true,
    });
    await favoredByMany(stack, who.userId, favored);

    await admin.signedIn.client.mutation(api.core.libraries.remove, { libraryId });

    await expect
      .poll(async () => leftOf(stack, libraryId, who.userId), { timeout: 30_000, interval: 200 })
      .toEqual(NOTHING);
  });

  it("keeps a photo with many favorites out of every list while it goes, and finishes it", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "purging");
    const vaultId = await makeVault(stack, who.userId);
    const [first, second] = await addPhotos(stack, vaultId, photosFrom(2));

    if (first === undefined || second === undefined) throw new Error("no photos");

    await favoredByMany(stack, (await sharedAdmin(stack)).userId, first);

    const drop = () =>
      runFunction(
        stack,
        internal.photos.probe.drop,
        { place: vaultId, photoIds: [first] },
        Schema.Boolean,
      );

    expect(await drop()).toBe(false);
    expect(await shelfOf(stack, first)).toBe("purging");

    const { client } = who.signedIn;

    expect(await refusal(client.query(api.photos.assets.get, { photoId: first }))).toBe(
      "not_found",
    );
    expect(await client.query(api.photos.timeline.months, { shelf: "timeline" })).toEqual([
      { month: "2024-07", count: 1 },
    ]);
    expect(await client.query(api.photos.vault.get, {})).toEqual({ id: vaultId, bytes: 1000 });

    await expect.poll(drop, { timeout: 30_000, interval: 10 }).toBe(true);
    expect(await shelfOf(stack, first)).toBeNull();

    const { kept, counted } = await tallyOf(stack, vaultId);

    expect(kept).toEqual(counted);
  });
});
