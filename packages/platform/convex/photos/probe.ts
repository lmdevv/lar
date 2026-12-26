import { v } from "convex/values";
import type { Infer } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { claimFolders } from "../core/folders";
import { inOrder } from "../core/lib/inOrder";
import { deleteGrantsBatch, grantCreator } from "../core/permissions/grants";
import { itemCount, withLibraryItems } from "../core/scans";
import { archived, isVaultPhoto, purged, restored, trashed } from "./life";
import type { Change, PhotoFields } from "./life";
import { monthOf } from "./months";
import { photosPage } from "./purge";
import { photosAfter } from "./walk";
import type { Passed } from "./walk";
import { bytesIn, dropPhotos, makeVault, movePhotos, vaultOf } from "./write";
import type { NewPhoto, PhotoMove, PlaceId } from "./write";

/**
 * The stack suite's seam into photos, as `music/probe.ts` is for music: vaults and libraries with
 * photos in them, made through the writer without an upload or a scan, moves replayed on a place,
 * and reads of the rows and counts a test compares. The server never calls it.
 */

/** Photos one seed call adds, and one tally reads. */
const SEED_MAX = 1000;

const placeId = v.union(v.id("photoVaults"), v.id("libraries"));

/** A photo to seed: its name, when it was taken, and its size, 1,000 bytes when absent. */
const seededPhoto = v.object({
  name: v.string(),
  takenAt: v.number(),
  bytes: v.optional(v.number()),
  state: v.optional(v.union(v.literal("processing"), v.literal("ready"), v.literal("failed"))),
});

type SeededPhoto = Infer<typeof seededPhoto>;

/** What a phone's photo is read into, as large a row as most are. */
const factsOf = ({ name, takenAt, bytes = 1000, state = "ready" }: SeededPhoto) => ({
  kind: "image" as const,
  state,
  takenAt,
  takenOffset: 120,
  takenFrom: "exif" as const,
  name,
  bytes,
  width: 4032,
  height: 3024,
  durationMs: null,
  blur: "3OcRJYB4d3h/iIeHeEh3eIhw+j2w",
  version: "seeded",
  camera: {
    make: "Seed",
    model: "Seed Phone 1",
    lens: "Seed Phone 1 back camera 5.7mm f/1.8",
    aperture: 1.8,
    exposureSeconds: 0.01,
    iso: 100,
    focalLengthMm: 5.7,
  },
  position: { lat: 40.4168, lng: -3.7038 },
});

const isVaultId = (db: DatabaseReader, place: PlaceId): place is Id<"photoVaults"> =>
  db.normalizeId("photoVaults", place) !== null;

const newPhoto = (db: DatabaseReader, place: PlaceId, photo: SeededPhoto): NewPhoto =>
  isVaultId(db, place)
    ? {
        ...factsOf(photo),
        place,
        shelf: "timeline",
        source: { kind: "upload", uploadId: photo.name, sha256: "0".repeat(64) },
      }
    : {
        ...factsOf(photo),
        place,
        shelf: "timeline",
        source: { kind: "file", path: `/probe/${place}/${photo.name}.jpg`, mtimeMs: 0 },
      };

/**
 * Runs `moves` through the writer, moving a library's item count with them as its scan would. A
 * library that is gone has no count, and leaves what becomes of its photos to the writer.
 */
const moveIn = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  place: PlaceId,
  moves: ReadonlyArray<PhotoMove>,
): Promise<ReadonlyArray<Id<"photos">>> => {
  if (isVaultId(ctx.db, place) || (await ctx.db.get(place)) === null) {
    return (await movePhotos(ctx, moves)).inserted;
  }

  return withLibraryItems(ctx, place, async () => {
    const { inserted, added, removed } = await movePhotos(ctx, moves);

    return { value: inserted, added, removed };
  });
};

/** Makes `ownerId`'s vault, or finds it. */
export const vault = internalMutation({
  args: { ownerId: v.id("users") },
  returns: v.id("photoVaults"),
  handler: (ctx, { ownerId }) => makeVault(ctx, ownerId),
});

/** Makes a photo library managed by `managerId`, with a folder of its own and no scan queued. */
export const library = internalMutation({
  args: { managerId: v.id("users"), name: v.string() },
  returns: v.id("libraries"),
  handler: async (ctx, { managerId, name }) => {
    const libraryId = await ctx.db.insert("libraries", { name, kind: "photos", lastScan: null });

    await claimFolders(ctx, libraryId, [`/probe/${libraryId}`]);
    await grantCreator(ctx, { type: "library", id: libraryId }, managerId);

    return libraryId;
  },
});

/** Adds up to 1,000 photos to the timeline of a vault or a library, and answers their ids. */
export const add = internalMutation({
  args: { place: placeId, photos: v.array(seededPhoto) },
  returns: v.array(v.id("photos")),
  handler: async (ctx, { place, photos }) => {
    const added = await moveIn(
      ctx,
      place,
      photos.map((photo) => ({ before: null, after: newPhoto(ctx.db, place, photo) })),
    );

    return [...added];
  },
});

/** Writes a photo again with another date, as a changed file is read again. */
export const retake = internalMutation({
  args: { photoId: v.id("photos"), takenAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { photoId, takenAt }) => {
    const photo = await ctx.db.get(photoId);

    if (photo === null) throw new Error(`No photo ${photoId}`);

    await moveIn(ctx, photo.place, [{ before: photo, after: withDate(photo, takenAt) }]);

    return null;
  },
});

/** A photo's fields without the two Convex adds. */
const fieldsOf = (photo: Doc<"photos">): PhotoFields => {
  const { _id, _creationTime, ...fields } = photo;

  return fields;
};

const withDate = (photo: Doc<"photos">, takenAt: number): PhotoFields => ({
  ...fieldsOf(photo),
  takenAt,
});

/** A library's photo with its file gone, or found again; a vault's photo is never either. */
const found = (photo: Doc<"photos">): PhotoFields => {
  const fields = fieldsOf(photo);

  if (isVaultPhoto(fields)) return fields;

  if (fields.shelf === "purging") return fields;

  return fields.shelf === "missing"
    ? { ...fields, shelf: "timeline" }
    : { ...fields, shelf: "missing" };
};

/** One change to the photo at `at` in the place, counted past its end from the start again. */
const change = v.union(
  v.object({ kind: v.literal("add"), takenAt: v.number(), bytes: v.number() }),
  v.object({
    kind: v.union(
      v.literal("archive"),
      v.literal("unarchive"),
      v.literal("trash"),
      v.literal("restore"),
      /** A library's file going missing, or being found again. */
      v.literal("find"),
      v.literal("purge"),
      v.literal("delete"),
    ),
    at: v.number(),
  }),
  v.object({ kind: v.literal("retake"), at: v.number(), takenAt: v.number() }),
);

type PlaceChange = Infer<typeof change>;

const NOW = Date.UTC(2026, 0, 1);

const reshelved = (photo: Doc<"photos">, asked: Change): PhotoFields =>
  asked.kind === "to" ? asked.fields : fieldsOf(photo);

/** What `asked` makes of `photo`; what cannot be done to it writes it again as it is. */
const changed = (
  photo: Doc<"photos">,
  asked: Exclude<PlaceChange, { readonly kind: "add" }>,
): PhotoFields | null => {
  if (asked.kind === "delete") return null;

  if (asked.kind === "purge") return purged(photo);

  if (asked.kind === "retake") return withDate(photo, asked.takenAt);

  if (asked.kind === "find") return found(photo);

  if (!isVaultPhoto(photo)) return fieldsOf(photo);

  if (asked.kind === "trash") return reshelved(photo, trashed(photo, NOW));

  if (asked.kind === "restore") return reshelved(photo, restored(photo));

  return reshelved(photo, archived(photo, asked.kind === "archive", NOW));
};

const photosOf = (db: DatabaseReader, place: PlaceId): Promise<ReadonlyArray<Doc<"photos">>> =>
  db
    .query("photos")
    .withIndex("by_place_shelf_taken", (q) => q.eq("place", place))
    .take(SEED_MAX);

/**
 * Replays `calls` on a place, each a list of changes that one call of `movePhotos` makes together.
 * Two changes of one photo in a call keep the first, since a call moves a photo once.
 */
export const replay = internalMutation({
  args: { place: placeId, calls: v.array(v.array(change)) },
  returns: v.null(),
  handler: async (ctx, { place, calls }) => {
    await inOrder(calls, async (changes) => {
      const photos = await photosOf(ctx.db, place);
      const moved = new Set<Id<"photos">>();

      const moves = changes.flatMap((asked, n): ReadonlyArray<PhotoMove> => {
        if (asked.kind === "add") {
          return [{ before: null, after: newPhoto(ctx.db, place, { ...asked, name: `new-${n}` }) }];
        }

        const photo = photos[asked.at % Math.max(photos.length, 1)];

        if (photo === undefined || moved.has(photo._id)) return [];

        moved.add(photo._id);

        return [{ before: photo, after: changed(photo, asked) }];
      });

      await moveIn(ctx, place, moves);
    });

    return null;
  },
});

const count = v.object({ shelf: v.string(), month: v.string(), count: v.number() });

const tallied = v.object({
  months: v.array(count),
  bytes: v.number(),
  /** A library's photos on disk, as its item count holds them; null for a vault. */
  items: v.union(v.number(), v.null()),
});

/** A place's months, bytes, and items: as they are kept, and as its photos add up to. */
export const tally = internalQuery({
  args: { place: placeId },
  returns: v.object({ kept: tallied, counted: tallied }),
  handler: async (ctx, { place }) => {
    const photos = await photosOf(ctx.db, place);
    const live = photos.filter((photo) => photo.shelf !== "purging");
    const months = new Map<string, Infer<typeof count>>();

    for (const { shelf, takenAt } of live) {
      const key = `${shelf} ${monthOf(takenAt)}`;

      months.set(key, {
        shelf,
        month: monthOf(takenAt),
        count: (months.get(key)?.count ?? 0) + 1,
      });
    }

    const kept = await ctx.db
      .query("photoMonths")
      .withIndex("by_place_shelf_month", (q) => q.eq("place", place))
      .take(SEED_MAX);

    const inOneOrder = (rows: ReadonlyArray<Infer<typeof count>>) =>
      rows.toSorted((one, other) =>
        `${one.shelf} ${one.month}` < `${other.shelf} ${other.month}` ? -1 : 1,
      );

    const vaulted = isVaultId(ctx.db, place);

    return {
      kept: {
        months: inOneOrder(kept.map(({ shelf, month, count: n }) => ({ shelf, month, count: n }))),
        bytes: vaulted ? await bytesIn(ctx.db, place) : 0,
        items: vaulted ? null : await itemCount(ctx.db, place),
      },
      counted: {
        months: inOneOrder([...months.values()]),
        bytes: vaulted ? live.reduce((sum, photo) => sum + photo.bytes, 0) : 0,
        items: vaulted ? null : live.filter((photo) => photo.shelf !== "missing").length,
      },
    };
  },
});

/**
 * The photos of a place on a shelf, as a purge walks them `count` at a time, and as their index
 * holds them.
 */
export const walk = internalQuery({
  args: { place: placeId, count: v.number() },
  returns: v.object({ walked: v.array(v.id("photos")), shelved: v.array(v.id("photos")) }),
  handler: async (ctx, { place, count: rows }) => {
    const from = async (passed: Passed | null): Promise<ReadonlyArray<Id<"photos">>> => {
      const page = await photosAfter(ctx.db, place, passed, rows);
      const last = page.at(-1);
      const ids = page.map((photo) => photo._id);

      if (last === undefined || last.shelf === "purging" || page.length < rows) return ids;

      const { shelf, takenAt, tie } = last;

      return [...ids, ...(await from({ shelf, takenAt, tie }))];
    };

    const photos = await photosOf(ctx.db, place);

    return {
      walked: [...(await from(null))],
      shelved: photos.flatMap((photo) => (photo.shelf === "purging" ? [] : [photo._id])),
    };
  },
});

/** Drops up to 100 of a place's photos as a purge does, and answers whether they are all gone. */
export const drop = internalMutation({
  args: { place: placeId, photoIds: v.array(v.id("photos")) },
  returns: v.boolean(),
  handler: async (ctx, { place, photoIds }) => {
    const photos = await Promise.all(photoIds.map(async (id) => ctx.db.get(id)));
    const given = photos.flatMap((photo) => (photo === null ? [] : [photo]));

    if (isVaultId(ctx.db, place)) return (await dropPhotos(ctx, given)).done;

    return withLibraryItems(ctx, place, async () => {
      const { done, removed } = await dropPhotos(ctx, given);

      return { value: done, added: 0, removed };
    });
  },
});

/** A photo's shelf, or null once its row is gone. */
export const shelfOf = internalQuery({
  args: { photoId: v.id("photos") },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, { photoId }) => (await ctx.db.get(photoId))?.shelf ?? null,
});

/** The date each favorite of a photo carries. */
export const favoriteDates = internalQuery({
  args: { photoId: v.id("photos") },
  returns: v.array(v.number()),
  handler: async (ctx, { photoId }) =>
    (
      await ctx.db
        .query("photoFavorites")
        .withIndex("by_photo", (q) => q.eq("photoId", photoId))
        .take(SEED_MAX)
    ).map((row) => row.takenAt),
});

/** Which rows of a place, and of a person, the photos tables and grants still hold. */
export const left = internalQuery({
  args: { place: placeId, userId: v.id("users") },
  returns: v.object({
    place: v.boolean(),
    vault: v.boolean(),
    photos: v.boolean(),
    months: v.boolean(),
    bytes: v.boolean(),
    grants: v.boolean(),
    favorites: v.boolean(),
  }),
  handler: async (ctx, { place, userId }) => {
    const [photo, month, shard, grant, favorite] = await Promise.all([
      ctx.db
        .query("photos")
        .withIndex("by_place_shelf_taken", (q) => q.eq("place", place))
        .first(),
      ctx.db
        .query("photoMonths")
        .withIndex("by_place_shelf_month", (q) => q.eq("place", place))
        .first(),
      ctx.db
        .query("counters")
        .withIndex("by_name_shard", (q) => q.eq("name", `photoVaultBytes:${place}`))
        .first(),
      ctx.db
        .query("grants")
        .withIndex("by_resource_principal", (q) =>
          q
            .eq("resourceType", isVaultId(ctx.db, place) ? "photoVault" : "library")
            .eq("resourceId", place),
        )
        .first(),
      ctx.db
        .query("photoFavorites")
        .withIndex("by_user_taken", (q) => q.eq("userId", userId))
        .first(),
    ]);

    return {
      place: (await ctx.db.get(place)) !== null,
      vault: (await vaultOf(ctx.db, userId)) !== null,
      photos: photo !== null,
      months: month !== null,
      bytes: shard !== null,
      grants: grant !== null,
      favorites: favorite !== null,
    };
  },
});

/** Runs one page of the photos purge of a library, and schedules nothing. */
export const purgePage = internalMutation({
  args: { libraryId: v.id("libraries"), cursor: v.union(v.string(), v.null()) },
  returns: v.object({ cursor: v.union(v.string(), v.null()), more: v.boolean() }),
  handler: async (ctx, { libraryId, cursor }) => ({
    ...(await photosPage(ctx, libraryId, cursor)),
  }),
});

/** Whether a person, or an account that is gone, holds a grant of its own on anything. */
export const holdsGrant = internalQuery({
  args: { userId: v.id("users") },
  returns: v.boolean(),
  handler: async (ctx, { userId }) =>
    (await ctx.db
      .query("grants")
      .withIndex("by_principal_resource", (q) => q.eq("principal", userId))
      .first()) !== null,
});

/** Deletes every grant on a vault, as an account cleanup that stopped after them leaves it. */
export const ungrant = internalMutation({
  args: { vaultId: v.id("photoVaults") },
  returns: v.null(),
  handler: async (ctx, { vaultId }) => {
    await deleteGrantsBatch(ctx.db, { type: "photoVault", id: vaultId }, SEED_MAX);

    return null;
  },
});
