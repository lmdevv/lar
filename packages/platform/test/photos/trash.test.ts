import { derivedFolder } from "@lar-media/contracts/photos";
import { Schema } from "effect";
import { beforeAll, describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import crons from "../../convex/crons";
import { inOrder } from "../../convex/core/lib/inOrder";
import { NOTE_MS } from "../../convex/photos/trashClock";
import { deleteByHand, insertByHand, patchByHand, replaceByHand, runFunction } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  addPhotos,
  idsOf,
  isPhotoId,
  keyFor,
  leftOf,
  makeAlbum,
  makeLibrary,
  makeVault,
  putIn,
  removeAccount,
  shareAlbum,
  storedAlbum,
  tallyOf,
  timelinePage,
} from "./seed";
import {
  DAY_MS,
  batch,
  batches,
  askForRun,
  clockNow,
  countAll,
  firstBatch,
  goesFor,
  letNoteCome,
  letRun,
  noteTime,
  notesDue,
  ownsClock,
  scheduledFor,
  setClock,
  startRun,
  trash,
  trashDaysAgo,
  trashedAt,
  vaultsOf,
} from "./trashing";
import { begin, committed, foundAt, hashNow, start } from "./uploading";
import { storedOf } from "./worker";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 1);

const MINUTE_MS = 60_000;

const photosFrom = (count: number) =>
  Array.from({ length: count }, (_, n) => ({
    name: `p${n}-${unique()}`,
    takenAt: JULY + n * MINUTE_MS,
  }));

/** A person with a vault of `count` photos on the timeline. */
const keeper = async (core: CoreStack, name: string, count: number) => {
  const who = await member(core, name);
  const vaultId = await makeVault(core, who.userId);

  return { who, vaultId, photos: await addPhotos(core, vaultId, photosFrom(count)) };
};

/** Each photo's shelf, or null once it is gone. */
const shelvesOf = async (core: CoreStack, photoIds: ReadonlyArray<Id<"photos">>) =>
  (await storedOf(core, photoIds)).map((photo) => photo?.shelf ?? null);

const restore = (who: Member, photoIds: ReadonlyArray<Id<"photos">>) =>
  who.signedIn.client.mutation(api.photos.assets.restore, { photoIds: [...photoIds] });

const empty = (who: Member, confirm = true) =>
  who.signedIn.client.mutation(api.photos.trash.empty, { confirm });

/** Looks at the trash, and answers how many are in it and what empties it as it is then. */
const look = async (who: Member) => {
  const { client } = who.signedIn;
  const { photos, asOf } = await client.query(api.photos.trash.get, {});

  if (asOf === null) throw new Error("There is nothing in the trash");

  return {
    photos,
    emptyThat: () => client.mutation(api.photos.trash.empty, { confirm: true, asOf }),
  };
};

const trashPage = (who: Member) => timelinePage(who.signedIn, { shelf: "trash" });

const onlyOne = <Item>(items: ReadonlyArray<Item>): Item => {
  const [one] = items;

  if (one === undefined) throw new Error("There is none");

  return one;
};

/** That a vault's counts and bytes are what its photos add up to. */
const expectCounted = async (core: CoreStack, vaultId: Id<"photoVaults">): Promise<void> => {
  const { kept, counted } = await tallyOf(core, vaultId);

  expect(kept).toEqual(counted);
};

/** A photo uploaded to the vault of `who`, by its hash. */
const uploaded = async (core: CoreStack, who: Member) => {
  const sha256 = hashNow();
  const uploadId = await begin(core, who, { sha256 });
  const { photoId } = await committed(core, who, uploadId, sha256);

  if (!isPhotoId(photoId)) throw new Error("A photo has an ID");

  return { photoId, uploadId, sha256 };
};

describe("the crons", () => {
  it("ask once a day for the trash to be emptied, and do nothing else with it", () => {
    const daily = Object.values(crons.crons).filter(({ name }) => name.startsWith("photos/trash:"));

    expect(daily.map(({ name, schedule }) => ({ name, schedule }))).toEqual([
      { name: "photos/trash:sweep", schedule: { type: "daily", hourUTC: 4, minuteUTC: 0 } },
    ]);
  });
});

describe.skipIf(stack === undefined)("the trash", { timeout: 120_000 }, () => {
  ownsClock(stack);

  beforeAll(async () => {
    if (stack === undefined) return;
    await countAll(stack);
  });

  it("deletes what has been in it for 30 days, and nothing else of anyone's", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "aged", 5);
    const other = await keeper(stack, "aged-neighbour", 2);
    const libraryId = await makeLibrary(stack, who, `Aged ${unique()}`);
    const files = await addPhotos(stack, libraryId, photosFrom(2));
    const [over, almost, archived, shown, early] = photos;

    if (
      over === undefined ||
      almost === undefined ||
      archived === undefined ||
      shown === undefined ||
      early === undefined
    ) {
      throw new Error("no photos");
    }

    const { client } = who.signedIn;

    await client.mutation(api.photos.assets.archive, { photoIds: [archived], archived: true });
    await trashDaysAgo(stack, who, [over], 30);
    await trashDaysAgo(stack, who, [almost], 30 - 1 / 12);
    await trashDaysAgo(stack, who, [early], 29);
    await trashDaysAgo(stack, other.who, other.photos.slice(0, 1), 29);
    expect(await refusal(trash(who, files))).toBe("forbidden");

    await letRun(stack, await startRun(stack));
    await expect
      .poll(async () => shelvesOf(stack, [over]), { timeout: 30_000, interval: 100 })
      .toEqual([null]);

    expect(await shelvesOf(stack, [almost, early, archived, shown])).toEqual([
      "trash",
      "trash",
      "archive",
      "timeline",
    ]);
    expect(await shelvesOf(stack, [...other.photos, ...files])).toEqual([
      "trash",
      "timeline",
      "timeline",
      "timeline",
    ]);
    await expectCounted(stack, vaultId);
    expect((await tallyOf(stack, vaultId)).kept.bytes).toBe(4000);
    expect(await client.query(api.photos.timeline.months, { shelf: "trash" })).toEqual([
      { month: "2024-07", count: 2 },
    ]);
  });

  it("keeps a photo that was taken out of it before its batch, however it was", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "rescued", 150);
    const { client } = who.signedIn;
    const [before, during] = [await uploaded(stack, who), await uploaded(stack, who)];
    const first = photos.slice(0, 1);

    const [restored, filed, refused] = [
      photos.slice(1, 11),
      photos.slice(11, 21),
      photos.slice(21, 31),
    ];

    // Those rescued in the middle are the last to go, so the first batch does not meet them.
    await trashDaysAgo(stack, who, photos.slice(31), 60);
    await trashDaysAgo(stack, who, [...photos.slice(0, 31), before.photoId, during.photoId], 90);

    const run = await startRun(stack);

    await restore(who, first);
    expect(
      await start(stack, who, { sha256: before.sha256, checked: foundAt(before.uploadId) }),
    ).toMatchObject({ kind: "have", photoId: before.photoId, restored: true });

    const next = await batch(stack, firstBatch(vaultId, run));

    if (next === null) throw new Error("One batch deleted it all");

    await restore(who, [...restored, ...filed]);
    await client.mutation(api.photos.assets.archive, { photoIds: filed, archived: true });

    // Sent without its hash first, so only the end of the upload finds the photo.
    const again = await begin(stack, who);

    expect(
      await committed(stack, who, again, during.sha256, foundAt(during.uploadId)),
    ).toMatchObject({ photoId: during.photoId, restored: true });

    // The archive takes nothing out of the trash, and says so.
    expect(
      await refusal(
        client.mutation(api.photos.assets.archive, { photoIds: refused, archived: true }),
      ),
    ).toBe("conflict");

    await batches(stack, next);

    const kept = [...first, ...restored, before.photoId, during.photoId];

    expect(new Set(await shelvesOf(stack, kept))).toEqual(new Set(["timeline"]));
    expect(new Set(await shelvesOf(stack, filed))).toEqual(new Set(["archive"]));
    expect(new Set(await shelvesOf(stack, [...refused, ...photos.slice(31)]))).toEqual(
      new Set([null]),
    );
    await expectCounted(stack, vaultId);
  });

  it("deletes no photo whose restore was accepted while it was emptied", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "raced", 600);

    await trash(who, photos);
    expect(await empty(who)).toEqual({ photos: 600 });

    // From the last to go, five at a time, against batches of a hundred.
    const calls = Array.from({ length: 60 }, (_, n) =>
      photos.slice(600 - (n + 1) * 5, 600 - n * 5),
    );

    const answers = await Promise.all(calls.map((ids) => refusal(restore(who, ids))));

    await expect
      .poll(async () => (await trashPage(who)).page.length, { timeout: 60_000, interval: 100 })
      .toBe(0);

    const shelves = await inOrder(calls, (ids) => shelvesOf(stack, ids));

    // Whichever of the two came first, the photos are where the answer says.
    expect(shelves.map((five) => new Set(five))).toEqual(
      answers.map((answer) => new Set([answer === "accepted" ? "timeline" : null])),
    );
    expect(new Set(answers).size).toBeLessThanOrEqual(2);
    await expectCounted(stack, vaultId);
  });

  it("starts the 30 days of a photo anew when it is put there again", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "again", 2);

    await trashDaysAgo(stack, who, photos, 40);

    const [again, gone] = photos;

    if (again === undefined || gone === undefined) throw new Error("no photos");

    const goes = async (photoId: Id<"photos">) => goesFor(stack, await trashedAt(stack, photoId));

    const { goesAt } = onlyOne((await trashPage(who)).page);

    expect(goesAt).toBe(await goes(again));

    await restore(who, [again]);
    await trash(who, [again]);
    await batches(stack, firstBatch(vaultId, await startRun(stack)));

    expect(await shelvesOf(stack, [again, gone])).toEqual(["trash", null]);

    const listed = onlyOne((await trashPage(who)).page);
    const shown = await who.signedIn.client.query(api.photos.assets.get, { photoId: again });

    expect(listed.goesAt).toBe(await goes(again));
    expect(shown).toMatchObject({ shelf: "trash", goesAt: listed.goesAt });

    await restore(who, [again]);

    expect(onlyOne((await timelinePage(who.signedIn)).page).goesAt).toBeNull();
    expect(
      await who.signedIn.client.query(api.photos.assets.get, { photoId: again }),
    ).toMatchObject({ goesAt: null });
  });

  it("empties what is in it at the call, and keeps what is put there later", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "emptied", 5);
    const other = await keeper(stack, "emptied-neighbour", 2);

    await trash(who, photos.slice(0, 3));
    await trash(other.who, other.photos);
    expect(await refusal(empty(who, false))).toBe("invalid_args");
    expect(await empty(who)).toEqual({ photos: 3 });
    await trash(who, photos.slice(3));

    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, null, null, "trash", "trash"]);

    // An emptying that is far ahead of the photos trashed after it.
    await restore(who, photos.slice(3));
    const ahead = (await clockNow(stack)).lived + 5 * DAY_MS;

    await patchByHand(stack, "photoVaults", [vaultId], { emptiedAt: ahead, lastTrashedAt: ahead });
    await trash(who, photos.slice(3));
    await batches(stack, firstBatch(vaultId, null));

    expect(await shelvesOf(stack, photos.slice(3))).toEqual(["trash", "trash"]);
    expect(await shelvesOf(stack, other.photos)).toEqual(["trash", "trash"]);
    await expectCounted(stack, vaultId);
  });

  it("answers no photos for an empty trash, and to a person who has no vault", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "nothing", 1);

    expect(await empty(who)).toEqual({ photos: 0 });
    expect(await empty(await member(stack, "no-vault"))).toEqual({ photos: 0 });
    expect(await shelvesOf(stack, photos)).toEqual(["timeline"]);
  });

  it("is emptied of what its owner looked at, and of nothing put there since", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "looked", 4);
    const [first, second, later, last] = photos;

    if (!first || !second || !later || !last) throw new Error("There are four");

    expect(await who.signedIn.client.query(api.photos.trash.get, {})).toEqual({
      photos: 0,
      asOf: null,
    });
    await trash(who, [first, second]);

    const { photos: asked, emptyThat } = await look(who);

    // As many as before, and not the same ones.
    await restore(who, [second]);
    await trash(who, [later]);
    await trash(who, [last]);
    expect(asked).toBe(2);
    expect(await emptyThat()).toEqual({ photos: 1 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, "timeline", "trash", "trash"]);
    // Asked again, there is nothing left of them.
    expect(await emptyThat()).toEqual({ photos: 0 });
  });

  it("leaves a photo that took another's place since the look, though its clock is behind", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "swapped", 3);
    const [first, second, later] = photos;

    if (!first || !second || !later) throw new Error("There are three");

    const { lived } = await clockNow(stack);

    // As after an outage: the clock is an hour behind what it said when the first was put there.
    await trash(who, [first]);
    await setClock(stack, { lived: lived - NOTE_MS });
    await trash(who, [second]);

    const { photos: asked, emptyThat } = await look(who);

    await restore(who, [second]);
    await trash(who, [later]);
    expect(asked).toBe(2);
    expect(await emptyThat()).toEqual({ photos: 1 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, "timeline", "trash"]);
    await setClock(stack, { lived });
  });

  it("leaves the only photo there when it took another's place after an emptying", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "swapped-emptied", 3);
    const [first, second, later] = photos;

    if (!first || !second || !later) throw new Error("There are three");

    const { lived } = await clockNow(stack);

    await trash(who, [first]);
    expect(await empty(who)).toEqual({ photos: 1 });
    await expect
      .poll(async () => shelvesOf(stack, [first]), { timeout: 30_000, interval: 100 })
      .toEqual([null]);
    await setClock(stack, { lived: lived - NOTE_MS });
    await trash(who, [second]);

    const { photos: asked, emptyThat } = await look(who);

    await restore(who, [second]);
    await trash(who, [later]);
    expect(asked).toBe(1);
    expect(await emptyThat()).toEqual({ photos: 0 });
    await batches(stack, firstBatch(vaultId, null));
    expect(await shelvesOf(stack, photos)).toEqual([null, "timeline", "trash"]);
    await setClock(stack, { lived });
  });

  it("does so in a vault that noted no time in its trash yet", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "swapped-unnoted", 4);
    const [first, second, third, later] = photos;

    if (!first || !second || !third || !later) throw new Error("There are four");

    const { lived } = await clockNow(stack);

    await trash(who, [first]);
    await setClock(stack, { lived: lived - NOTE_MS });
    await trash(who, [second]);
    await trash(who, [third]);
    await replaceByHand(stack, vaultId, { ownerId: who.userId });

    const { emptyThat } = await look(who);

    // The one before the last leaves first, and tells nothing of the last.
    await restore(who, [second]);
    await restore(who, [third]);
    await trash(who, [later]);
    expect(await emptyThat()).toEqual({ photos: 1 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, "timeline", "timeline", "trash"]);
    await setClock(stack, { lived });
  });

  it("is emptied as it was looked at after a restored backup, but not as before it", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "looked-restored", 2);
    const [first, second] = photos;

    if (!first || !second) throw new Error("There are two");

    await trash(who, [first]);

    const before = await look(who);
    const { lived } = await clockNow(stack);

    await setClock(stack, { lived: lived + DAY_MS, from: lived + DAY_MS });
    expect(await refusal(before.emptyThat())).toBe("conflict");

    const after = await look(who);

    await trash(who, [second]);
    expect(await after.emptyThat()).toEqual({ photos: 1 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, "trash"]);
    await setClock(stack, { lived, from: 0 });
  });

  it("is emptied as it was looked at in an older database, or not at all", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "looked-older", 3);
    const [first, second, later] = photos;

    if (!first || !second || !later) throw new Error("There are three");

    await trash(who, [first]);

    const { id, ...backup } = await clockNow(stack);
    const note = await letNoteCome(stack);

    // Something is put there after the look, and then the database is put back with both in it.
    const one = await look(who);

    await trash(who, [second]);
    await patchByHand(stack, "photoTrash", [id], { ...backup, note });
    expect(await refusal(one.emptyThat())).toBe("conflict");
    expect(await shelvesOf(stack, photos)).toEqual(["trash", "trash", "timeline"]);

    const both = await look(who);

    expect(both.photos).toBe(2);
    expect(await both.emptyThat()).toEqual({ photos: 2 });
    await trash(who, [later]);
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, null, "trash"]);
    await countAll(stack);
  });

  it("is emptied by no API key, whatever it holds", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "key", 1);
    const key = await keyFor(stack, who, ["photos:read", "photos:play", "photos:edit"]);

    await key.client.mutation(api.photos.assets.trash, { photoIds: [...photos] });

    expect(await refusal(key.client.mutation(api.photos.trash.empty, { confirm: true }))).toBe(
      "forbidden",
    );
    expect(await shelvesOf(stack, photos)).toEqual(["trash"]);
  });

  it("takes a photo out of favorites, albums, covers, and counts, and lists its files", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "pointed-at", 3);
    const viewer = await member(stack, "pointed-viewer");
    const last = photos.slice(-1);
    const albumId = await makeAlbum(who, photos);
    const { client } = who.signedIn;
    const { photoId, uploadId, sha256 } = await uploaded(stack, who);

    await shareAlbum(who, albumId, viewer);
    await client.mutation(api.photos.assets.favorite, { photoIds: [...photos], favorite: true });

    const cover = async () =>
      (await viewer.signedIn.client.query(api.photos.albums.get, { albumId })).cover?.id;

    expect(await cover()).toBe(last[0]);

    await trash(who, [...last, photoId]);
    expect(await empty(who)).toEqual({ photos: 2 });
    await expect
      .poll(async () => shelvesOf(stack, [...last, photoId]), { timeout: 30_000, interval: 100 })
      .toEqual([null, null]);

    const favorites = await client.query(api.photos.favorites.list, {
      paginationOpts: { numItems: 10, cursor: null },
    });

    expect(idsOf(favorites).toSorted()).toEqual(photos.slice(0, 2).toSorted());
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 2, entries: 2 });
    expect(await cover()).toBe(photos[1]);
    await expectCounted(stack, vaultId);

    const files = await runFunction(
      stack,
      internal.photos.probe.garbageOf,
      { photoId },
      Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String })),
    );

    expect(files.map(({ path }) => path)).toEqual([derivedFolder(photoId)]);

    // The same file is a new photo now, not one the vault has.
    expect(await start(stack, who, { sha256, checked: foundAt(uploadId) })).toMatchObject({
      kind: "send",
    });
  });

  it("goes on after a stop at any batch, with every count right in between", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "stopped", 320);
    const albumId = await makeAlbum(who, photos.slice(0, 200));

    // The first to go, as the last of those that were trashed together.
    const favored = onlyOne(photos.slice(309));

    // More favorites than one batch deletes, so the photo is `purging` over several.
    await insertByHand(
      stack,
      "photoFavorites",
      Array.from({ length: 12 }, () => ({
        userId: who.userId,
        photoId: favored,
        takenAt: JULY,
        tie: "by hand",
      })),
    );
    await trashDaysAgo(stack, who, photos.slice(0, 310), 31);

    /** One batch of a run of its own, as if the server stopped after each. */
    const days = async (left: number): Promise<number> => {
      const next = await batch(stack, firstBatch(vaultId, await startRun(stack)));
      const { kept, counted } = await tallyOf(stack, vaultId);
      const album = await storedAlbum(stack, albumId);

      expect(kept).toEqual(counted);
      expect(album.count).toBe(album.entries);
      expect(kept.bytes).toBeLessThanOrEqual(left);

      return next === null ? 1 : 1 + (await days(kept.bytes));
    };

    expect(await batch(stack, firstBatch(vaultId, await startRun(stack)))).not.toBeNull();
    expect(await shelvesOf(stack, [favored])).toEqual(["purging"]);
    expect(await refusal(restore(who, [favored]))).toBe("not_found");
    expect(await days(320_000)).toBeLessThan(10);
    expect(new Set(await shelvesOf(stack, photos.slice(0, 310)))).toEqual(new Set([null]));
    expect(new Set(await shelvesOf(stack, photos.slice(310)))).toEqual(new Set(["timeline"]));
    expect(await storedAlbum(stack, albumId)).toMatchObject({ count: 0, entries: 0 });
  });

  it("keeps the trash of a suspended person, and starts its days anew once they are back", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { who, vaultId, photos } = await keeper(stack, "suspended", 2);
    const { client } = admin.signedIn;

    // The trash's clock says something else than the server's.
    await setClock(stack, { lived: (await clockNow(stack)).lived + 100 * DAY_MS });

    const purgeToday = async () => batches(stack, firstBatch(vaultId, await startRun(stack)));

    await trashDaysAgo(stack, who, photos, 40);
    await client.mutation(api.core.accounts.users.suspend, { userId: who.userId });
    await purgeToday();
    expect(await shelvesOf(stack, photos)).toEqual(["trash", "trash"]);

    await client.mutation(api.core.accounts.users.reactivate, { userId: who.userId });
    await purgeToday();
    expect(await shelvesOf(stack, photos)).toEqual(["trash", "trash"]);

    await patchByHand(stack, "photoVaults", [vaultId], {
      trashFrom: (await clockNow(stack)).lived - 31 * DAY_MS,
    });
    await purgeToday();
    expect(await shelvesOf(stack, photos)).toEqual([null, null]);
  });

  it("deletes nothing for 30 days after a backup was restored, unless its owner empties it", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "backup", 3);
    const [last] = photos.slice(-1);

    if (last === undefined) throw new Error("no photo");

    // As the snapshot had it: long in the trash, an emptying that was under way, and a person who
    // was suspended once.
    await trashDaysAgo(stack, who, photos, 40);

    const then = (await clockNow(stack)).lived;

    await patchByHand(stack, "photoVaults", [vaultId], {
      emptiedAt: then - 39 * DAY_MS,
      trashFrom: then - 50 * DAY_MS,
    });

    const under = await startRun(stack);
    const { id, ...before } = await clockNow(stack);

    await runFunction(
      stack,
      internal.core.maintenance.settleRestoredJobs,
      {},
      Schema.Struct({ settled: Schema.Finite }),
    );

    const { id: _, ...after } = await clockNow(stack);
    const { notedAt, lived, from, run } = after;

    expect({ from, run }).toEqual({ from: lived, run: null });
    expect((await notesDue(stack))[0]).toEqual({ lived, minutes: 60 });

    // As an import that was cut off puts the backup back only now, whose note had not come yet.
    await patchByHand(stack, "photoTrash", [id], before);
    await letRun(stack, under);
    await batches(stack, firstBatch(vaultId, under));
    await batches(stack, firstBatch(vaultId, null));
    expect(await shelvesOf(stack, photos)).toEqual(["trash", "trash", "trash"]);
    await patchByHand(stack, "photoTrash", [id], after);

    // The restore ends the run and the emptying in the snapshot, and the next day's deletes nothing.
    await letRun(stack, under);
    await batches(stack, firstBatch(vaultId, under));
    await batches(stack, firstBatch(vaultId, null));
    await batches(stack, firstBatch(vaultId, await startRun(stack)));
    expect(await shelvesOf(stack, photos)).toEqual(["trash", "trash", "trash"]);

    const { page } = await trashPage(who);

    const shown = await who.signedIn.client.query(api.photos.assets.get, {
      photoId: onlyOne(photos),
    });

    expect(page.map(({ goesAt }) => goesAt)).toEqual(
      Array.from({ length: 3 }, () => notedAt + 30 * DAY_MS),
    );
    expect(shown).toMatchObject({ goesAt: notedAt + 30 * DAY_MS });

    await restore(who, [last]);
    expect(await empty(who)).toEqual({ photos: 2 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, null, "timeline"]);

    // 30 days after the restore the run goes by the photos' own dates again.
    await trashDaysAgo(stack, who, [last], 40);
    await setClock(stack, { from: (await clockNow(stack)).lived - 31 * DAY_MS });
    await batches(stack, firstBatch(vaultId, await startRun(stack)));
    expect(await shelvesOf(stack, [last])).toEqual([null]);
    await countAll(stack);
  });

  it("stops a run that another one, or a restore, ended", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "ended-run", 1);

    await trashDaysAgo(stack, who, photos, 40);

    const ended = await startRun(stack);
    const run = await startRun(stack);

    expect(await batch(stack, firstBatch(vaultId, ended))).toBeNull();
    expect(await shelvesOf(stack, photos)).toEqual(["trash"]);

    await batches(stack, firstBatch(vaultId, run));
    expect(await shelvesOf(stack, photos)).toEqual([null]);

    // The one that ended starts no batches.
    await letRun(stack, ended);
    await letRun(stack, run);
    expect(scheduledFor(ended)).toEqual([]);
    expect(scheduledFor(run)).toContainEqual({ name: "photos/trash.js:purge", minutes: 0 });
  });

  it("is emptied by the run that was asked for at the first note an hour after the last", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "asked", 1);

    await trashDaysAgo(stack, who, photos, 40);
    // Calls of an earlier run, of which there are many for many vaults, stop once there is another.
    await startRun(stack);

    const { lived, run: before, from } = await clockNow(stack);

    // Also twice, as when a server that missed a day starts shortly before 04:00.
    await askForRun(stack);
    await askForRun(stack);
    expect(await clockNow(stack)).toMatchObject({ lived, from, run: before, wanted: true });

    // A note minutes after the last, as when the server starts, begins none.
    await letNoteCome(stack);

    const minutes = await clockNow(stack);

    expect(minutes).toMatchObject({ from, run: before, wanted: true });
    expect(minutes.lived).toBeGreaterThan(lived);
    expect(await shelvesOf(stack, photos)).toEqual(["trash"]);

    await setClock(stack, { notedAt: minutes.notedAt - NOTE_MS });
    await letNoteCome(stack);

    const hour = await clockNow(stack);

    expect(hour.run).not.toBe(before);
    expect(hour.lived - minutes.lived).toBeGreaterThanOrEqual(NOTE_MS);
    expect((await notesDue(stack))[0]).toEqual({ lived: hour.lived, minutes: 60 });

    // It waits, and stays asked for until its batches start.
    const run = hour.run ?? expect.unreachable();

    expect(hour.wanted).toBe(true);
    expect(scheduledFor(run)).toEqual([{ name: "photos/trash.js:vaults", minutes: 5 }]);
    expect(await shelvesOf(stack, photos)).toEqual(["trash"]);

    await letRun(stack, run);
    expect((await clockNow(stack)).wanted).toBe(false);
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null]);
    // Its own batches, which come minutes later, find it ended.
    await startRun(stack);
  });

  it("loses nothing in an older database, and starts its days anew at whatever comes next", async () => {
    if (stack === undefined) return;
    const core = stack;
    const { who, vaultId, photos } = await keeper(core, "imported", 3);
    const [old, first, second] = photos;

    if (old === undefined || first === undefined || second === undefined) {
      throw new Error("no photos");
    }

    await trashDaysAgo(core, who, [old], 40);
    await patchByHand(core, "photoVaults", [vaultId], { emptiedAt: (await clockNow(core)).lived });

    // As the backup may be: a run asked for and another under way, and an hour since the last note.
    const run = await startRun(core);

    await setClock(core, { wanted: true, notedAt: (await clockNow(core)).notedAt - NOTE_MS });

    const { id, ...backup } = await clockNow(core);
    const note = await letNoteCome(core);
    const { lived: latest } = await clockNow(core);

    /** Does something once the backup is back, and answers the clock after it. */
    const inBackup = async (act: () => Promise<object | number | null | void>) => {
      await patchByHand(core, "photoTrash", [id], { ...backup, note });
      await act();

      return clockNow(core);
    };

    const expectAnew = async (act: () => Promise<object | number | null | void>) => {
      const { from, run: goesOn, lived } = await inBackup(act);

      expect({ goesOn, from }).toEqual({ goesOn: null, from: lived });
      expect(lived).toBeGreaterThan(latest);
      expect((await notesDue(core))[0]).toEqual({ lived, minutes: 60 });
      expect(await shelvesOf(core, [old])).toEqual(["trash"]);
    };

    // No batch deletes anything, of the run that is under way or of what the owner emptied.
    await inBackup(() => letRun(core, run));
    await inBackup(() => batches(core, firstBatch(vaultId, run)));
    await inBackup(() => batches(core, firstBatch(vaultId, null)));
    expect(scheduledFor(run)).toEqual([]);
    expect(await shelvesOf(core, [old])).toEqual(["trash"]);

    await expectAnew(() => askForRun(core));
    await expectAnew(() => noteTime(core, latest));
    // Also at a live note that is behind the clock of the backup.
    await expectAnew(() => noteTime(core, backup.lived - 1));
    await expectAnew(() => trash(who, [first]));

    // One whose own note is still to come shows by a note that knows a later time.
    await setClock(core, { from: 0 });

    const { lived } = await clockNow(core);

    await noteTime(core, lived + DAY_MS);

    const anew = await clockNow(core);

    expect(anew).toMatchObject({ from: anew.lived, run: null, wanted: false });
    expect(anew.lived).toBeGreaterThan(lived + DAY_MS);

    // A note scheduled before that one does nothing, and has none after it.
    await noteTime(core, lived);
    expect(await clockNow(core)).toEqual(anew);
    expect((await notesDue(core))[0]).toEqual({ lived: anew.lived, minutes: 60 });

    // What an owner empties in it goes, as they ask now.
    await inBackup(() => empty(who));
    await expect
      .poll(async () => shelvesOf(core, [old, first, second]), { timeout: 30_000, interval: 100 })
      .toEqual([null, null, "timeline"]);
    await countAll(core);
  });

  it("goes by the time the server was up, so a clock that is wrong deletes nothing", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "wrong-clock", 2);
    const [older, newer] = photos;

    if (older === undefined || newer === undefined) throw new Error("no photos");

    await trashDaysAgo(stack, who, [older], 29);

    const { notedAt } = await clockNow(stack);

    const purgeToday = async () => batches(stack, firstBatch(vaultId, await startRun(stack)));

    // As after the server's clock went 40 days ahead, or it was off for as long; then 40 days back.
    await inOrder([notedAt - 40 * DAY_MS, notedAt + 40 * DAY_MS], async (at) => {
      const { lived } = await clockNow(stack);

      await setClock(stack, { notedAt: at });
      await purgeToday();
      await noteTime(stack, lived);
      expect(await clockNow(stack)).toMatchObject({ lived, run: null });
      await purgeToday();
      expect(await shelvesOf(stack, photos)).toEqual(["trash", "timeline"]);
    });
  });

  it("notes its clock before it counts anything from a time it does not know", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { who, vaultId, photos } = await keeper(stack, "unnoted", 3);
    const { client } = admin.signedIn;
    const [first, second, third] = photos;

    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("no photos");
    }

    const { lived, notedAt } = await clockNow(stack);
    const wrong = notedAt - 40 * DAY_MS;

    /** Does something with the clock as after 40 days without a note, and answers it after that. */
    const unnoted = async (act: () => Promise<object | null | void>) => {
      await setClock(stack, { lived, notedAt: wrong });
      await act();

      const now = await clockNow(stack);

      expect(now.lived).toBe(lived);
      expect(now.notedAt).toBeGreaterThan(wrong);
    };

    await unnoted(() => trash(who, [first]));
    expect(await trashedAt(stack, first)).toBe(lived);

    // The clock goes on from there, so what comes a second later has a time of its own.
    await setClock(stack, { notedAt: (await clockNow(stack)).notedAt - 1000 });
    await trash(who, [second]);
    expect(await trashedAt(stack, second)).toBeGreaterThan(lived);

    await unnoted(() => empty(who));
    expect(onlyOne(await vaultsOf(stack, who)).emptiedAt).toBeGreaterThanOrEqual(lived);
    await expect
      .poll(async () => shelvesOf(stack, [first, second]), { timeout: 30_000, interval: 100 })
      .toEqual([null, null]);

    await patchByHand(stack, "photoVaults", [vaultId], { emptiedAt: lived - 50 * DAY_MS });
    await trashDaysAgo(stack, who, [third], 40);
    await client.mutation(api.core.accounts.users.suspend, { userId: who.userId });
    await unnoted(() =>
      client.mutation(api.core.accounts.users.reactivate, { userId: who.userId }),
    );
    await batches(stack, firstBatch(vaultId, await startRun(stack)));
    expect(await shelvesOf(stack, [third])).toEqual(["trash"]);
  });

  it("is emptied of all it holds, also what is there from a later time than now", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "ahead", 6);
    const { lived } = await clockNow(stack);

    const [first, tied, alsoTied, soon, second, later] = photos;

    if (
      first === undefined ||
      tied === undefined ||
      alsoTied === undefined ||
      soon === undefined ||
      second === undefined ||
      later === undefined
    ) {
      throw new Error("no photos");
    }

    await trash(who, [first, tied, alsoTied, soon]);
    await patchByHand(stack, "photos", [tied, alsoTied], { trashedAt: lived + DAY_MS });
    await patchByHand(stack, "photos", [soon], { trashedAt: lived + DAY_MS / 2 });
    await patchByHand(stack, "photoVaults", [vaultId], { lastTrashedAt: lived + DAY_MS });
    expect(await empty(who)).toEqual({ photos: 4 });
    await expect
      .poll(async () => shelvesOf(stack, [first, tied, alsoTied, soon]), {
        timeout: 30_000,
        interval: 100,
      })
      .toEqual([null, null, null, null]);

    // Emptied again while the first emptying is still ahead, and with nothing in between.
    await trash(who, [second]);
    expect(await empty(who)).toEqual({ photos: 1 });
    await trash(who, [later]);
    await batches(stack, firstBatch(vaultId, null));
    await expect
      .poll(async () => shelvesOf(stack, [second]), { timeout: 30_000, interval: 100 })
      .toEqual([null]);
    expect(await shelvesOf(stack, [later])).toEqual(["trash"]);
    expect(await vaultsOf(stack, who)).toEqual([{ id: vaultId, emptiedAt: lived + DAY_MS + 1 }]);

    // One that is still ahead of everything there is never moved back.
    await patchByHand(stack, "photoVaults", [vaultId], { emptiedAt: lived + 5 * DAY_MS });
    expect(await empty(who)).toEqual({ photos: 1 });
    expect(await vaultsOf(stack, who)).toEqual([{ id: vaultId, emptiedAt: lived + 5 * DAY_MS }]);
  });

  it("counts what an emptying deletes over every month there is a photo of", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "months");
    const vaultId = await makeVault(stack, who.userId);

    const photos = await addPhotos(stack, vaultId, [
      ...photosFrom(2),
      { name: "august", takenAt: Date.UTC(2024, 7, 1) },
      { name: "long ago", takenAt: Date.UTC(1999, 7, 1) },
    ]);

    await trash(who, photos);
    expect(await empty(who)).toEqual({ photos: 4 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, null, null, null]);
  });

  it("is emptied before its clock was ever noted", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "first", 2);

    await deleteByHand(stack, "photoTrash", [(await clockNow(stack)).id]);
    await trash(who, photos);
    expect(await empty(who)).toEqual({ photos: 2 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, null]);
    await countAll(stack);
  });

  it("says when each photo goes by what its owner emptied, and since when their days count", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "told", 3);
    const [emptied, aged, fresh] = photos;

    if (emptied === undefined || aged === undefined || fresh === undefined) {
      throw new Error("no photos");
    }

    // The trash's clock says something else than the server's.
    await setClock(stack, { lived: (await clockNow(stack)).lived + 100 * DAY_MS });
    await trash(who, photos);

    const { lived, notedAt } = await clockNow(stack);

    await patchByHand(stack, "photos", [emptied], { trashedAt: lived - 20 * DAY_MS });
    await patchByHand(stack, "photos", [aged], { trashedAt: lived - 15 * DAY_MS });
    await patchByHand(stack, "photos", [fresh], { trashedAt: lived - 5 * DAY_MS });
    await patchByHand(stack, "photoVaults", [vaultId], {
      emptiedAt: lived - 20 * DAY_MS,
      trashFrom: lived - 10 * DAY_MS,
    });

    const goes = new Map([
      [emptied, notedAt],
      [aged, notedAt + 20 * DAY_MS],
      [fresh, notedAt + 25 * DAY_MS],
    ]);

    const listed = (await trashPage(who)).page.map(({ id, goesAt }) => [id, goesAt] as const);

    const shown = await Promise.all(
      photos.map((photoId) => who.signedIn.client.query(api.photos.assets.get, { photoId })),
    );

    expect(new Map<string, number | null>(listed)).toEqual(goes);
    expect(shown).toMatchObject([...goes.values()].map((goesAt) => ({ goesAt })));
  });

  it("finishes the next day an emptying that stopped, for a suspended person too", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const { who, vaultId, photos } = await keeper(stack, "unfinished", 4);
    const { lived } = await clockNow(stack);

    await trash(who, photos);
    await patchByHand(stack, "photos", photos.slice(0, 1), { trashedAt: lived - 3 * DAY_MS });
    await patchByHand(stack, "photos", photos.slice(1, 2), { trashedAt: lived - 2 * DAY_MS });
    await patchByHand(stack, "photoVaults", [vaultId], { emptiedAt: lived - 3 * DAY_MS });
    await batches(stack, firstBatch(vaultId, await startRun(stack)));
    expect(await shelvesOf(stack, photos)).toEqual([null, "trash", "trash", "trash"]);

    await patchByHand(stack, "photoVaults", [vaultId], { emptiedAt: lived - 2 * DAY_MS });
    await admin.signedIn.client.mutation(api.core.accounts.users.suspend, { userId: who.userId });
    await batches(stack, firstBatch(vaultId, await startRun(stack)));
    expect(await shelvesOf(stack, photos)).toEqual([null, null, "trash", "trash"]);
  });

  it("is emptied of a photo that was half deleted before", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "half", 2);
    const half = onlyOne(photos);

    await insertByHand(
      stack,
      "photoFavorites",
      Array.from({ length: 12 }, () => ({
        userId: who.userId,
        photoId: half,
        takenAt: JULY,
        tie: "by hand",
      })),
    );
    await trashDaysAgo(stack, who, [half], 31);
    await batch(stack, firstBatch(vaultId, await startRun(stack)));
    expect(await shelvesOf(stack, [half])).toEqual(["purging"]);

    await trash(who, photos.slice(1));
    expect(await empty(who)).toEqual({ photos: 1 });
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 30_000, interval: 100 })
      .toEqual([null, null]);
    await expectCounted(stack, vaultId);
  });

  it("is deleted in every vault, however many there are", async () => {
    if (stack === undefined) return;
    const owner = await member(stack, "many-vaults");

    // More vaults than one call starts, which one person can only have by hand. The last of them
    // has a page of others before it, whoever else has one.
    await insertByHand(
      stack,
      "photoVaults",
      Array.from({ length: 101 }, () => ({ ownerId: owner.userId })),
    );

    const vaults = (await vaultsOf(stack, owner)).map(({ id }) => id);
    const vaultId = vaults.at(-1) ?? expect.unreachable();
    const photos = await addPhotos(stack, vaultId, photosFrom(1));

    await runFunction(
      stack,
      internal.photos.probe.replay,
      { place: vaultId, calls: [[{ kind: "trash", at: 0 }]] },
      Schema.Null,
    );
    await patchByHand(stack, "photos", photos, {
      trashedAt: (await clockNow(stack)).lived - 31 * DAY_MS,
    });
    await letRun(stack, await startRun(stack));
    await expect
      .poll(async () => shelvesOf(stack, photos), { timeout: 60_000, interval: 100 })
      .toEqual([null]);
    await deleteByHand(stack, "photoVaults", vaults);
  });

  it("is deleted with its owner's account while it is emptied", async () => {
    if (stack === undefined) return;
    const { who, vaultId, photos } = await keeper(stack, "deleted", 450);

    await trash(who, photos);
    await empty(who);
    await removeAccount(await sharedAdmin(stack), who);

    expect(await leftOf(stack, vaultId, who.userId)).toMatchObject({
      place: false,
      photos: false,
      months: false,
      bytes: false,
    });
  });

  it("is listed only when asked for: the timeline is the shelf of a list that names none", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "default", 3);
    const { client } = who.signedIn;

    await trash(who, photos.slice(0, 1));

    const listed = await client.query(api.photos.timeline.page, {
      paginationOpts: { numItems: 10, cursor: null },
    });

    expect(idsOf(listed).toSorted()).toEqual(photos.slice(1).toSorted());
    expect(await client.query(api.photos.timeline.months, {})).toEqual([
      { month: "2024-07", count: 2 },
    ]);
  });

  it("keeps an album's photos out of an emptying that only the album's viewer asks for", async () => {
    if (stack === undefined) return;
    const { who, photos } = await keeper(stack, "lender", 1);
    const viewer = await keeper(stack, "borrower", 1);
    const albumId = await makeAlbum(who, photos);

    await shareAlbum(who, albumId, viewer.who, "collaborator");
    await putIn(viewer.who, albumId, viewer.photos);
    await trash(who, photos);

    expect(await empty(viewer.who)).toEqual({ photos: 0 });
    expect(await shelvesOf(stack, [...photos, ...viewer.photos])).toEqual(["trash", "timeline"]);
  });
});
