import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { insertByHand, runFunction } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { allPages } from "../pages";
import { share } from "../probe";
import type { Session } from "../probe";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  addPhotos,
  albumPage,
  idsOf,
  leftOf,
  makeAlbum,
  makeLibrary,
  makeVault,
  putIn,
  removeAccount,
  shareAlbum,
  storedAlbum,
  tallyOf,
} from "./seed";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 15);

type AlbumId = Id<"photoAlbums">;

const photosFrom = (count: number, from = JULY) =>
  Array.from({ length: count }, (_, n) => ({ name: `p${n}`, takenAt: from + n * 60_000 }));

const GONE = { detailsId: null, count: null, entries: 0, first: [], grants: [] };

/** How many photos an album counts, and how many it has. */
const countsOf = async (core: CoreStack, albumId: AlbumId) => {
  const { count, entries } = await storedAlbum(core, albumId);

  return [count, entries];
};

const updatedAt = async ({ signedIn }: Session, albumId: AlbumId): Promise<number> =>
  (await signedIn.client.query(api.photos.albums.get, { albumId })).updatedAt;

const settlesAt = (core: CoreStack, albumId: AlbumId, entries: number) =>
  expect
    .poll(async () => countsOf(core, albumId), { timeout: 30_000, interval: 100 })
    .toEqual([entries, entries]);

/** An album of `owner` that `adder` edits, with photos from the vault and a library of each. */
interface Shared {
  readonly owner: Member;
  readonly adder: Member;
  readonly albumId: AlbumId;
  readonly vaults: Readonly<Record<"owner" | "adder", Id<"photoVaults">>>;
  readonly library: Id<"libraries">;
  readonly photos: Readonly<Record<"owners" | "adders" | "librarys", ReadonlyArray<Id<"photos">>>>;
}

const sharedAlbum = async (core: CoreStack, label: string, each = 3): Promise<Shared> => {
  const admin = await sharedAdmin(core);

  const [owner, adder] = await Promise.all([
    member(core, `${label}-owner`),
    member(core, `${label}-adder`),
  ]);

  const [owners, adders, library, albumId] = await Promise.all([
    makeVault(core, owner.userId),
    makeVault(core, adder.userId),
    makeLibrary(core, admin, `Common ${unique()}`),
    makeAlbum(owner),
  ]);

  await share(admin, library, { kind: "user", userId: owner.userId }, "view");
  await share(admin, library, { kind: "user", userId: adder.userId }, "view");
  await shareAlbum(owner, albumId, adder, "collaborator");

  const [first, second, third] = await Promise.all([
    addPhotos(core, owners, photosFrom(each)),
    addPhotos(core, adders, photosFrom(each)),
    addPhotos(core, library, photosFrom(each)),
  ]);

  await putIn(owner, albumId, first);
  await putIn(adder, albumId, [...second, ...third]);

  return {
    owner,
    adder,
    albumId,
    vaults: { owner: owners, adder: adders },
    library,
    photos: { owners: first, adders: second, librarys: third },
  };
};

const unshare = (owner: Session, albumId: AlbumId, who?: Session) =>
  owner.signedIn.client.mutation(
    api.photos.albums.unshare,
    who === undefined ? { albumId } : { albumId, principal: { kind: "user", userId: who.userId } },
  );

/** Drops photos of a place as a purge does, until they are gone. */
const dropAll = async (
  core: CoreStack,
  place: Id<"photoVaults"> | Id<"libraries">,
  photoIds: ReadonlyArray<Id<"photos">>,
  calls = 0,
): Promise<number> =>
  (await runFunction(
    core,
    internal.photos.probe.drop,
    { place, photoIds: [...photoIds] },
    Schema.Boolean,
  ))
    ? calls + 1
    : dropAll(core, place, photoIds, calls + 1);

describe.skipIf(stack === undefined)("deleting", { timeout: 180_000 }, () => {
  it("an album takes its entries and grants, in batches, and no photo", async () => {
    if (stack === undefined) return;

    const { owner, adder, albumId, vaults, library, photos } = await sharedAlbum(
      stack,
      "album-gone",
      220,
    );

    const kept = await makeAlbum(adder, photos.adders.slice(0, 5));

    await shareAlbum(owner, albumId, "household");
    await owner.signedIn.client.mutation(api.photos.albums.remove, { albumId });
    expect(await refusal(albumPage(adder, albumId))).toBe("not_found");

    await expect
      .poll(async () => storedAlbum(stack, albumId), { timeout: 30_000, interval: 100 })
      .toEqual(GONE);

    expect(await countsOf(stack, kept)).toEqual([5, 5]);

    const places = [vaults.owner, vaults.adder, library];

    const counts = await inOrder(places, async (place) =>
      (await tallyOf(stack, place)).counted.months.reduce((sum, { count }) => sum + count, 0),
    );

    expect(counts).toEqual([220, 220, 220]);
  });

  it("a photo takes its entry out of every album, and off each album's count", async () => {
    if (stack === undefined) return;
    const { owner, adder, albumId, vaults, photos } = await sharedAlbum(stack, "photo-gone");
    const [gone, ...left] = photos.adders;

    if (gone === undefined) throw new Error("no photo");

    // More albums than one call takes a photo out of.
    const others = await inOrder(
      Array.from({ length: 12 }, (_, n) => n),
      async () => makeAlbum(adder, [gone, ...left]),
    );

    expect(await dropAll(stack, vaults.adder, [gone])).toBeGreaterThan(1);

    expect(await countsOf(stack, albumId)).toEqual([8, 8]);

    const counts = await inOrder(others, async (id) => countsOf(stack, id));

    expect(counts).toEqual(others.map(() => [left.length, left.length]));
    expect(idsOf(await albumPage(owner, albumId))).not.toContain(gone);
  });

  it("a hundred photos at once stays within one call, however many albums and people keep them", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "photo-crowd");
    const vaultId = await makeVault(stack, owner.userId);
    const photoIds = await addPhotos(stack, vaultId, photosFrom(100));

    // Each has more favorites, and is in more albums, than one call deletes of a photo.
    await insertByHand(
      stack,
      "photoFavorites",
      photoIds.flatMap((photoId) =>
        Array.from({ length: 20 }, () => ({
          userId: owner.userId,
          photoId,
          takenAt: JULY,
          tie: "by hand",
        })),
      ),
    );

    const albums = await inOrder(
      Array.from({ length: 20 }, (_, n) => n),
      async () => makeAlbum(owner, photoIds),
    );

    await dropAll(stack, vaultId, photoIds);
    expect(await leftOf(stack, vaultId, owner.userId)).toMatchObject({
      photos: false,
      favorites: false,
      entries: false,
    });
    expect(await inOrder(albums, async (id) => countsOf(stack, id))).toEqual(
      albums.map(() => [0, 0]),
    );
  });

  it("a library takes its photos out of albums, and leaves the others", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { owner, albumId, library, photos } = await sharedAlbum(stack, "library-gone", 120);

    await admin.signedIn.client.mutation(api.core.libraries.remove, { libraryId: library });
    await settlesAt(stack, albumId, 240);

    const { first } = await storedAlbum(stack, albumId);

    expect(first.map(({ photoId }) => photoId).toSorted()).toEqual(
      [...photos.owners, ...photos.adders].toSorted(),
    );
    expect((await albumPage(owner, albumId)).page).toHaveLength(200);
  });

  it.each(["revoked", "lowered", "stopped for everyone", "left"] as const)(
    "a person's part in an album (%s) takes their own photos out for good",
    async (how) => {
      if (stack === undefined) return;
      const { owner, adder, albumId, photos } = await sharedAlbum(stack, "part-gone");
      const before = await updatedAt(owner, albumId);

      if (how === "revoked") await unshare(owner, albumId, adder);
      else if (how === "lowered") await shareAlbum(owner, albumId, adder, "viewer");
      else if (how === "stopped for everyone") await unshare(owner, albumId);
      else await unshare(adder, albumId, adder);

      // What they added from the library was never theirs to lend, so it stays.
      const stays = [...photos.owners, ...photos.librarys].toSorted();

      expect(idsOf(await albumPage(owner, albumId)).toSorted()).toEqual(stays);
      await settlesAt(stack, albumId, stays.length);

      // It is new once they are out, also when no one but the person themselves did anything.
      expect(await updatedAt(owner, albumId)).toBeGreaterThan(before);

      // Being let in again lends nothing again.
      await shareAlbum(owner, albumId, adder, "collaborator");
      expect(idsOf(await albumPage(owner, albumId)).toSorted()).toEqual(stays);
    },
  );

  it("a person's part lends none of it again when they are let back in at once", async () => {
    if (stack === undefined) return;

    // More than one call of the cleanup takes out.
    const { owner, adder, albumId, vaults, photos } = await sharedAlbum(stack, "part-back", 520);
    const later = await addPhotos(stack, vaults.adder, photosFrom(5, JULY + 1));

    await unshare(owner, albumId, adder);
    await shareAlbum(owner, albumId, adder, "collaborator");
    await putIn(adder, albumId, later);
    await settlesAt(stack, albumId, 1045);

    const seen = (await allPages((options) => albumPage(owner, albumId, options), 200)).flatMap(
      idsOf,
    );

    expect(seen.toSorted()).toEqual([...photos.owners, ...photos.librarys, ...later].toSorted());
  });

  it("a person's part ends at the last photo they had added, even within one call", async () => {
    if (stack === undefined) return;
    const { owner, adder, albumId, photos } = await sharedAlbum(stack, "part-until");
    const [first, last, after] = photos.adders;
    const { first: entries } = await storedAlbum(stack, albumId);
    const until = entries.find(({ photoId }) => photoId === last)?.addedAt;

    if (until === undefined) throw new Error("no entry");

    // The three went in by one call, so the times of their entries share a millisecond.
    await runFunction(
      stack,
      internal.photos.albums.withdraw,
      { albumId, userId: adder.userId, until, cursor: null },
      Schema.Null,
    );

    const seen = idsOf(await albumPage(owner, albumId));

    expect(seen).toHaveLength(7);
    expect(seen).toContain(after);
    expect(seen).not.toContain(first);
  });

  it("an account takes its albums, the grants on them, and what its vault lent elsewhere", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { owner, adder, albumId, vaults, library } = await sharedAlbum(stack, "account", 520);

    // The adder's own album, with the grants of others, and more of their photos than one batch takes.
    const theirs = await makeAlbum(adder);

    await shareAlbum(adder, theirs, owner, "collaborator");
    await shareAlbum(adder, theirs, "household");
    await putIn(owner, theirs, await addPhotos(stack, vaults.owner, photosFrom(510, JULY + 1)));

    const before = await updatedAt(owner, albumId);

    await removeAccount(admin, adder);

    expect(await updatedAt(owner, albumId)).toBeGreaterThan(before);
    expect(await storedAlbum(stack, theirs)).toEqual(GONE);
    expect(await refusal(albumPage(owner, theirs))).toBe("not_found");
    expect(await leftOf(stack, vaults.adder, adder.userId)).toEqual({
      place: false,
      vault: false,
      photos: false,
      uploads: false,
      months: false,
      bytes: false,
      grants: false,
      favorites: false,
      albums: false,
      // The photos of a library that it added were never its own, so they stay.
      entries: true,
    });

    expect(await countsOf(stack, albumId)).toEqual([1040, 1040]);
    expect((await storedAlbum(stack, albumId)).grants).toHaveLength(1);
    expect((await tallyOf(stack, vaults.owner)).kept.bytes).toBe(1_030_000);
    expect((await tallyOf(stack, library)).kept.items).toBe(520);
  });

  it("an account goes on from any stop, with its photos, uploads, and albums all full", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    const [who, other] = await Promise.all([member(stack, "stops"), member(stack, "stops-other")]);

    const [vaultId, library] = await Promise.all([
      makeVault(stack, who.userId),
      makeLibrary(stack, admin, `Common ${unique()}`),
    ]);

    await share(admin, library, { kind: "user", userId: who.userId }, "view");

    // More of each than one batch takes: photos, a photo's albums and favorites, uploads, entries.
    const photoIds = await addPhotos(stack, vaultId, photosFrom(130));
    const common = await addPhotos(stack, library, photosFrom(620));

    const theirs = await inOrder([1, 2, 3, 4, 5, 6], async () => {
      const albumId = await makeAlbum(other);

      await shareAlbum(other, albumId, who, "collaborator");
      await putIn(who, albumId, photoIds);

      return albumId;
    });

    const mine = [await makeAlbum(who, [...photoIds, ...common]), await makeAlbum(who, photoIds)];

    await insertByHand(
      stack,
      "photoFavorites",
      photoIds.flatMap((photoId) =>
        Array.from({ length: 6 }, () => ({
          userId: who.userId,
          photoId,
          takenAt: JULY,
          tie: "by hand",
        })),
      ),
    );
    await who.signedIn.client.mutation(api.photos.assets.favorite, {
      photoIds: common.slice(0, 150),
      favorite: true,
    });

    const [, shared] = mine;

    if (shared === undefined) throw new Error("no album");

    // More than one batch takes, though a household has fewer people.
    await insertByHand(
      stack,
      "grants",
      Array.from({ length: 150 }, () => ({
        resourceType: "photoAlbum" as const,
        resourceId: shared,
        principal: other.userId,
        level: "view" as const,
      })),
    );

    const upload = { vaultId, name: "a.jpg", bytes: 1, sha256: null, modifiedAt: JULY };
    const expiresAt = Date.now() + 1e8;
    const [receiptOf] = photoIds;

    if (receiptOf === undefined) throw new Error("no photo");

    await insertByHand(stack, "photoUploads", [
      ...Array.from({ length: 100 }, () => ({
        ...upload,
        expiresAt,
        state: { kind: "open" as const },
      })),
      ...Array.from({ length: 150 }, () => ({
        ...upload,
        expiresAt,
        state: { kind: "done" as const, photoId: receiptOf, had: true, restored: false },
      })),
    ]);

    const parts = ["photos", "uploads", "vault", "albums", "favorites"] as const;

    /** How many batches ran with each part still there. Each batch is a call that knows no other. */
    const run = async (
      until: (typeof parts)[number],
      ran: Readonly<Record<(typeof parts)[number], number>>,
    ): Promise<typeof ran> => {
      const left = await leftOf(stack, vaultId, who.userId);

      if (!left[until]) return ran;

      if (ran[until] === 50) throw new Error(`The ${until} are still there after 50 batches`);

      await runFunction(
        stack,
        internal.photos.probe.purgeBatch,
        { userId: who.userId },
        Schema.Boolean,
      );

      // An album of someone else counts what it still has, wherever the work stops.
      const [first] = theirs;

      if (first === undefined) throw new Error("no album");

      const [count, entries] = await countsOf(stack, first);

      expect(count).toBe(entries);

      return run(until, {
        photos: ran.photos + Number(left.photos),
        uploads: ran.uploads + Number(left.uploads),
        vault: ran.vault + Number(left.vault),
        albums: ran.albums + Number(left.albums),
        favorites: ran.favorites + Number(left.favorites),
      });
    };

    const none = { photos: 0, uploads: 0, vault: 0, albums: 0, favorites: 0 };
    const ran = await run("uploads", none);

    expect(ran.photos).toBeGreaterThan(2);
    expect(ran.uploads - ran.photos).toBe(3);
    expect(await leftOf(stack, vaultId, who.userId)).toMatchObject({ vault: true, albums: true });

    // An account's cleanup that stopped here an hour ago, as a restored backup or a crash has it.
    await insertByHand(stack, "accountDeletions", [
      {
        userId: who.userId,
        startedAt: Date.now() - 3_600_000,
        updatedAt: Date.now() - 3_600_000,
        stage: "photos",
        cleaned: 0,
      },
    ]);
    await runFunction(stack, internal.core.accounts.deletion.recoverAndSweep, {}, Schema.Null);

    const left = () => leftOf(stack, vaultId, who.userId);

    await expect.poll(left, { timeout: 60_000, interval: 100 }).toEqual({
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
    });
    expect(await inOrder(mine, async (id) => storedAlbum(stack, id))).toEqual([GONE, GONE]);
    expect(await inOrder(theirs, async (id) => countsOf(stack, id))).toEqual(
      theirs.map(() => [0, 0]),
    );
    expect((await tallyOf(stack, library)).kept.items).toBe(620);
  });

  it("an account tells an admin nothing of the albums it had or was in", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { owner, adder, library } = await sharedAlbum(stack, "account-count");
    const none = await member(stack, "account-none");

    // All three see the library, whose grant an admin made and is told of.
    await share(admin, library, { kind: "user", userId: none.userId }, "view");

    const [plain, collaborator, whose] = await inOrder([none, adder, owner], async (who) =>
      removeAccount(admin, who),
    );

    expect([collaborator?.cleaned, whose?.cleaned]).toEqual([plain?.cleaned, plain?.cleaned]);
  });
});

describe.skipIf(stack === undefined)("an album's count", { timeout: 120_000 }, () => {
  it("equals its entries whatever is added and taken out at once", async () => {
    if (stack === undefined) return;
    const { owner, adder, albumId, vaults, photos } = await sharedAlbum(stack, "count", 40);
    const more = await addPhotos(stack, vaults.owner, photosFrom(100, JULY + 7));

    const change = (
      who: Session,
      kind: "addPhotos" | "removePhotos",
      ids: ReadonlyArray<Id<"photos">>,
    ) => who.signedIn.client.mutation(api.photos.albums[kind], { albumId, photoIds: [...ids] });

    await Promise.all([
      change(owner, "addPhotos", more.slice(0, 60)),
      change(owner, "addPhotos", more.slice(30, 100)),
      change(owner, "removePhotos", photos.adders.slice(0, 20)),
      change(adder, "removePhotos", photos.adders.slice(10, 30)),
      change(adder, "removePhotos", photos.owners.slice(0, 5)),
      change(adder, "addPhotos", photos.librarys),
      dropAll(stack, vaults.adder, photos.adders.slice(0, 40)),
    ]);

    // 100 more, 35 of the owner's first 40, the library's 40, and none of the adder's.
    expect(await countsOf(stack, albumId)).toEqual([175, 175]);
    expect((await owner.signedIn.client.query(api.photos.albums.get, { albumId })).count).toBe(175);
  });
});
