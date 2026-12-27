import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { insertByHand, runFunction } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { allPages } from "../pages";
import { share, unshare } from "../probe";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { addPhotos, idsOf, makeLibrary, makeVault, timelinePage } from "./seed";

const stack = coreStackFromEnvFile();

const DAY_MS = 24 * 60 * 60 * 1000;

const JULY = Date.UTC(2024, 6, 1);

/** Four photos two days apart, the first `from` days into July. */
const days = (from: number) =>
  Array.from({ length: 4 }, (_, n) => ({
    name: `d${from + 2 * n}`,
    takenAt: JULY + (from + 2 * n) * DAY_MS,
  }));

const favorite = (who: Member, photoIds: ReadonlyArray<Id<"photos">>, wanted = true) =>
  who.signedIn.client.mutation(api.photos.assets.favorite, {
    photoIds: [...photoIds],
    favorite: wanted,
  });

const favoritesOf = async (who: Member): Promise<ReadonlyArray<Id<"photos">>> =>
  (
    await allPages(
      (paginationOpts) => who.signedIn.client.query(api.photos.favorites.list, { paginationOpts }),
      3,
    )
  ).flatMap(idsOf);

const at = <Item>(items: ReadonlyArray<Item>, index: number): Item => {
  const item = items[index];

  if (item === undefined) throw new Error(`nothing at ${index}`);

  return item;
};

const favoriteDates = (core: CoreStack, photoId: Id<"photos">) =>
  runFunction(core, internal.photos.probe.favoriteDates, { photoId }, Schema.Array(Schema.Finite));

describe.skipIf(stack === undefined)("favorites", { timeout: 120_000 }, () => {
  it("list a person's own by date over every place, and only what they still see", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);

    const [who, other] = await Promise.all([
      member(stack, "favorites"),
      member(stack, "favorites-other"),
    ]);

    const vaultId = await makeVault(stack, who.userId);
    const libraryId = await makeLibrary(stack, admin, `Favorites ${unique()}`);
    const viewer = { kind: "user" as const, userId: who.userId };

    await share(admin, libraryId, viewer, "view");

    const mine = await addPhotos(stack, vaultId, days(0));
    const shared = await addPhotos(stack, libraryId, days(1));
    const newestFirst = [3, 2, 1, 0].flatMap((n) => [at(shared, n), at(mine, n)]);

    // Each answer names the photos the call changed, and none it found as they were asked to be.
    expect(await favorite(who, [...mine, ...shared.slice(1)])).toEqual([
      ...mine,
      ...shared.slice(1),
    ]);
    expect(await favorite(who, [...mine, ...shared])).toEqual([at(shared, 0)]);
    expect(await favorite(who, mine)).toEqual([]);

    expect(await favoritesOf(who)).toEqual(newestFirst);
    expect(await favoritesOf(other)).toEqual([]);

    const { client } = who.signedIn;

    await client.mutation(api.photos.assets.archive, { photoIds: [at(mine, 3)], archived: true });
    await client.mutation(api.photos.assets.trash, { photoIds: [at(mine, 0)] });

    expect(await favoritesOf(who)).toEqual(newestFirst.filter((id) => id !== at(mine, 0)));

    await unshare(admin, libraryId, viewer);

    expect(await favoritesOf(who)).toEqual([at(mine, 3), at(mine, 2), at(mine, 1)]);

    // A photo no longer shared can still be taken out, and one never favorited is no error.
    expect(await favorite(who, [at(shared, 0)], false)).toEqual([at(shared, 0)]);
    expect(await favorite(other, [at(shared, 0)], false)).toEqual([]);
    await client.mutation(api.photos.assets.restore, { photoIds: [at(mine, 0)] });
    await share(admin, libraryId, viewer, "view");

    expect(await favoritesOf(who)).toEqual(newestFirst.filter((id) => id !== at(shared, 0)));
  });

  it("take only photos that are ready and on a shelf", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "favorites-ready");
    const vaultId = await makeVault(stack, who.userId);

    const photos = await addPhotos(stack, vaultId, [
      { name: "ready", takenAt: JULY },
      { name: "processing", takenAt: JULY, state: "processing" },
      { name: "failed", takenAt: JULY, state: "failed" },
      { name: "trashed", takenAt: JULY },
    ]);

    await who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: [at(photos, 3)] });

    expect(
      await Promise.all(
        photos.slice(1).map(async (id) => refusal(favorite(who, [at(photos, 0), id]))),
      ),
    ).toEqual(["conflict", "conflict", "conflict"]);
    expect(await favoritesOf(who)).toEqual([]);
  });

  it("follow a photo to its new date, however many people favor it", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "favorites-date");
    const vaultId = await makeVault(stack, who.userId);

    const [older, newer] = await addPhotos(stack, vaultId, [
      { name: "older", takenAt: JULY },
      { name: "newer", takenAt: JULY + DAY_MS },
    ]);

    if (older === undefined || newer === undefined) throw new Error("no photos");

    await favorite(who, [older, newer]);

    // More favorites of one photo than one call follows, by hand: nobody reads them.
    const reader = await member(stack, "favorites-date-many");

    await insertByHand(
      stack,
      "photoFavorites",
      Array.from({ length: 250 }, () => ({
        userId: reader.userId,
        photoId: older,
        takenAt: JULY,
        tie: "by hand",
      })),
    );

    const moved = JULY + 5 * DAY_MS;

    await runFunction(
      stack,
      internal.photos.probe.retake,
      { photoId: older, takenAt: moved },
      Schema.Null,
    );

    await expect
      .poll(async () => new Set(await favoriteDates(stack, older)), { timeout: 15_000 })
      .toEqual(new Set([moved]));
    expect(await favoriteDates(stack, older)).toHaveLength(251);
    expect(await favoritesOf(who)).toEqual([older, newer]);
    expect(idsOf(await timelinePage(who.signedIn))).toEqual([older, newer]);
  });
});
