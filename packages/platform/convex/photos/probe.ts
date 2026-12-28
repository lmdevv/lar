import { v } from "convex/values";
import type { Infer } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { claimFolders } from "../core/folders";
import { wakeNow } from "../core/jobs/probe";
import { cancel, enqueue } from "../core/jobs/queue";
import { activeJobFor, holdKind } from "../core/jobs/store";
import { inOrder } from "../core/lib/inOrder";
import { deleteGrantsBatch, grantCreator } from "../core/permissions/grants";
import { itemCount, withLibraryItems } from "../core/scans";
import { purgeUserPhotosBatch } from "./accountCleanup";
import { archived, fieldsOf, isVaultPhoto, purged, restored, trashed } from "./life";
import type { Change, PhotoFields } from "./life";
import { jobFor } from "./leftovers";
import { monthOf } from "./months";
import { photosPage } from "./purge";
import { purgeTrashStep, trashStep } from "./trash";
import { readPhotos } from "./queue";
import { photosAfter } from "./walk";
import type { Passed } from "./walk";
import {
  ALBUM_MAX,
  addEntries,
  bytesIn,
  detailsOf,
  discard,
  dropGarbage,
  dropPhotos,
  keepDisk,
  makeVault,
  movePhotos,
  nameTrashNote,
  renewUpload,
  vaultOf,
} from "./write";
import type { NewPhoto, PhotoMove, PlaceId } from "./write";

/**
 * The stack suite's seam into photos, as `music/probe.ts` is for music: vaults and libraries with
 * photos in them, made through the writer without an upload or a scan, moves replayed on a place,
 * and reads of the rows and counts a test compares. The server never calls it.
 */

/** Photos one seed call adds, and one tally reads. */
const SEED_MAX = 1000;

const placeId = v.union(v.id("photoVaults"), v.id("libraries"));

const seededSize = v.object({ width: v.number(), height: v.number() });

/** A photo to seed: its name, when it was taken, and its size, 1,000 bytes when absent. */
const seededPhoto = v.object({
  name: v.string(),
  takenAt: v.number(),
  bytes: v.optional(v.number()),
  state: v.optional(v.union(v.literal("processing"), v.literal("ready"), v.literal("failed"))),
  kind: v.optional(v.union(v.literal("image"), v.literal("video"))),
  /** What joins the two files of a Live Photo. */
  liveId: v.optional(v.string()),
  /** A phone's full size when absent. */
  size: v.optional(seededSize),
  /** The hash of an uploaded file; the same for each photo that names none. */
  sha256: v.optional(v.string()),
});

type SeededPhoto = Infer<typeof seededPhoto>;

/** What a phone's photo is read into, as large a row as most are. */
const factsOf = ({
  name,
  takenAt,
  bytes = 1000,
  state = "ready",
  kind = "image",
  liveId,
  size = { width: 4032, height: 3024 },
}: SeededPhoto) => ({
  kind,
  state,
  takenAt,
  takenOffset: 120,
  takenFrom: "exif" as const,
  name,
  bytes,
  width: size.width,
  height: size.height,
  durationMs: kind === "video" ? 3000 : null,
  blur: "3OcRJYB4d3h/iIeHeEh3eIhw+j2w",
  version: "seeded",
  batch: null,
  tries: 0,
  denied: false,
  stale: false,
  play: kind === "video" ? ("ready" as const) : null,
  liveId: liveId ?? null,
  clip: null,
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
        source: { kind: "upload", uploadId: photo.name, sha256: photo.sha256 ?? "0".repeat(64) },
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

/** The mark of the photos folder, made when there is none, for each server of the suite to have. */
export const disk = internalMutation({
  args: {},
  returns: v.string(),
  handler: (ctx) => keepDisk(ctx.db, crypto.randomUUID()),
});

/** Has every photo wait to be read and copied, or lets them go on, while a test moves the folder. */
export const wait = internalMutation({
  args: { waits: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { waits }) => {
    await holdKind(ctx, "photos.ingest", waits);
    await holdKind(ctx, "photos.video", waits);

    return null;
  },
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

/** Adds photos to a vault as finished uploads: waiting for the job this queues. */
export const upload = internalMutation({
  args: {
    vaultId: v.id("photoVaults"),
    names: v.array(v.string()),
    /** The size of each file; 1,000 bytes when absent. */
    bytes: v.optional(v.number()),
  },
  returns: v.array(v.id("photos")),
  handler: async (ctx, { vaultId, names, bytes = 1000 }) => {
    const { inserted } = await readPhotos(
      ctx,
      names.map((name) => ({
        before: null,
        after: {
          ...newPhoto(ctx.db, vaultId, { name, takenAt: 0, bytes, state: "processing" }),
          version: null,
        },
      })),
    );

    return [...inserted];
  },
});

/** What each photo waits for and shows, null for one that is gone. */
export const stored = internalQuery({
  args: { photoIds: v.array(v.id("photos")) },
  returns: v.array(
    v.union(
      v.object({
        shelf: v.string(),
        state: v.string(),
        version: v.union(v.string(), v.null()),
        batch: v.union(v.string(), v.null()),
        tries: v.number(),
        play: v.union(v.string(), v.null()),
      }),
      v.null(),
    ),
  ),
  handler: (ctx, { photoIds }) =>
    Promise.all(
      photoIds.map(async (id) => {
        const photo = await ctx.db.get(id);

        if (photo === null) return null;

        const { shelf, state, version, batch, tries, play } = photo;

        return { shelf, state, version, batch, tries, play };
      }),
    ),
});

/** Starts the batch of every job `crowd` queues. */
const CROWD = "probe-";

/** Queues jobs that read no photo, as many as a large library's scan leaves waiting. */
export const crowd = internalMutation({
  args: { jobs: v.number() },
  returns: v.null(),
  handler: async (ctx, { jobs }) => {
    await inOrder(
      Array.from({ length: jobs }, () => `${CROWD}${crypto.randomUUID()}`),
      (batch) => enqueue(ctx, { kind: "photos.ingest", batch, photoIds: [], libraryId: null }),
    );

    return null;
  },
});

/** Cancels what `crowd` queued, up to 500 jobs. */
export const disperse = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const queued = await ctx.db
      .query("jobs")
      .withIndex("by_kind_ready", (q) =>
        q.eq("payload.kind", "photos.ingest").eq("status", "queued"),
      )
      .take(500);

    await inOrder(
      queued.filter(
        ({ payload }) => payload.kind === "photos.ingest" && payload.batch.startsWith(CROWD),
      ),
      (job) => cancel(ctx, job._id, null),
    );

    return null;
  },
});

/**
 * Lets a photo's next try begin now, and answers how much longer it was to wait; null when
 * none waits.
 */
export const hurry = internalMutation({
  args: { photoId: v.id("photos") },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, { photoId }) => {
    const photo = await ctx.db.get(photoId);
    const payload = photo === null ? null : jobFor(photo);
    const job = payload === null ? null : await activeJobFor(ctx.db, payload);

    return job === null ? null : wakeNow(ctx, job);
  },
});

/** The folders of a photo that wait to be deleted, among the latest 1,000. */
export const garbageOf = internalQuery({
  args: { photoId: v.id("photos") },
  returns: v.array(v.object({ id: v.id("photoGarbage"), path: v.string() })),
  handler: async (ctx, { photoId }) =>
    (await ctx.db.query("photoGarbage").withIndex("by_at").order("desc").take(SEED_MAX))
      .filter(({ path }) => path.split("/")[1] === photoId)
      .map(({ _id, path }) => ({ id: _id, path })),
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

/** Writes a photo as its file was read: with the id that joins a Live Photo, or null for none. */
export const read = internalMutation({
  args: { photoId: v.id("photos"), liveId: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { photoId, liveId }) => {
    const photo = await ctx.db.get(photoId);

    if (photo === null) throw new Error(`No photo ${photoId}`);

    await moveIn(ctx, photo.place, [{ before: photo, after: { ...fieldsOf(photo), liveId } }]);

    return null;
  },
});

/**
 * Takes the id of a Live Photo's clip away, which parts the two, and then writes the photo as it was
 * before that, as only a defect would.
 */
export const revert = internalMutation({
  args: { photoId: v.id("photos"), clipId: v.id("photos") },
  returns: v.null(),
  handler: async (ctx, { photoId, clipId }) => {
    const [photo, clip] = await Promise.all([ctx.db.get(photoId), ctx.db.get(clipId)]);

    if (photo === null || clip === null) throw new Error("No such Live Photo");

    await moveIn(ctx, clip.place, [{ before: clip, after: { ...fieldsOf(clip), liveId: null } }]);
    await moveIn(ctx, photo.place, [{ before: photo, after: fieldsOf(photo) }]);

    return null;
  },
});

/** Has the file of a library's photo go missing, or be found again when it is. */
export const flip = internalMutation({
  args: { photoId: v.id("photos") },
  returns: v.null(),
  handler: async (ctx, { photoId }) => {
    const photo = await ctx.db.get(photoId);

    if (photo === null) throw new Error(`No photo ${photoId}`);

    await moveIn(ctx, photo.place, [{ before: photo, after: found(photo) }]);

    return null;
  },
});

const file = v.object({
  id: v.id("photos"),
  name: v.string(),
  kind: v.string(),
  shelf: v.string(),
  clip: v.union(v.id("photos"), v.null()),
  trashedAt: v.union(v.number(), v.null()),
});

/** Every file of a place, up to 1,000, with where it is and the clip it names. */
export const files = internalQuery({
  args: { place: placeId },
  returns: v.array(file),
  handler: async (ctx, { place }) =>
    (await photosOf(ctx.db, place)).map((photo) => ({
      id: photo._id,
      name: photo.name,
      kind: photo.kind,
      shelf: photo.shelf,
      clip: photo.clip,
      trashedAt: photo.shelf === "trash" ? photo.trashedAt : null,
    })),
});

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

  if (asked.kind === "trash") return reshelved(photo, trashed(photo, NOW, undefined));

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
          const { takenAt, bytes } = asked;
          const after = newPhoto(ctx.db, place, { name: `new-${n}`, takenAt, bytes });

          return [{ before: null, after }];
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
        items: vaulted ? null : live.filter(({ shelf }) => shelf === "timeline").length,
      },
    };
  },
});

/**
 * The rows that take room in a vault, for a test to add up on its own: its photos but those being
 * deleted, and its unfinished uploads.
 */
export const roomRows = internalQuery({
  args: { vaultId: v.id("photoVaults") },
  returns: v.object({
    photos: v.array(
      v.object({ id: v.id("photos"), sha256: v.string(), bytes: v.number(), shelf: v.string() }),
    ),
    uploads: v.array(
      v.object({
        id: v.id("photoUploads"),
        sha256: v.union(v.string(), v.null()),
        bytes: v.number(),
      }),
    ),
  }),
  handler: async (ctx, { vaultId }) => {
    const uploads = await ctx.db
      .query("photoUploads")
      .withIndex("by_vault_state", (q) => q.eq("vaultId", vaultId))
      .take(SEED_MAX);

    return {
      photos: (await photosOf(ctx.db, vaultId)).flatMap((photo) =>
        isVaultPhoto(photo) && photo.shelf !== "purging"
          ? [
              {
                id: photo._id,
                sha256: photo.source.sha256,
                bytes: photo.bytes,
                shelf: photo.shelf,
              },
            ]
          : [],
      ),
      uploads: uploads.flatMap(({ _id, sha256, bytes, state }) =>
        state.kind === "open" ? [{ id: _id, sha256, bytes }] : [],
      ),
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
      const { done, added, removed } = await dropPhotos(ctx, given);

      return { value: done, added, removed };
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

/** Ends the wait of these uploads, and of the latest 1,000 files that wait to be deleted. */
export const elapse = internalMutation({
  args: { uploadIds: v.array(v.id("photoUploads")) },
  returns: v.null(),
  handler: async (ctx, { uploadIds }) => {
    await Promise.all(
      uploadIds.map(async (id) => {
        const waiting = await ctx.db.get(id);

        if (waiting !== null) await renewUpload(ctx.db, waiting, 0);
      }),
    );

    const garbage = await ctx.db
      .query("photoGarbage")
      .withIndex("by_at", (q) => q.gt("at", 0))
      .order("desc")
      .take(SEED_MAX);

    await dropGarbage(
      ctx.db,
      garbage.map(({ _id }) => _id),
    );
    await discard(
      ctx.db,
      garbage.map(({ path }) => path),
      0,
    );

    return null;
  },
});

/** How much longer each upload waits for its next use, in ms. */
export const waitsOf = internalQuery({
  args: { uploadIds: v.array(v.id("photoUploads")) },
  returns: v.object({ waits: v.array(v.number()) }),
  handler: async (ctx, { uploadIds }) => {
    const uploads = await Promise.all(uploadIds.map((id) => ctx.db.get(id)));

    return { waits: uploads.map((one) => (one?.expiresAt ?? 0) - Date.now()) };
  },
});

/** Has the server delete these files of its photos folder. */
export const discardFiles = internalMutation({
  args: { paths: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { paths }) => {
    await discard(ctx.db, paths, 0);

    return null;
  },
});

/** Which rows of a place, and of a person, the photos tables and grants still hold. */
export const left = internalQuery({
  args: { place: placeId, userId: v.id("users") },
  returns: v.object({
    place: v.boolean(),
    vault: v.boolean(),
    photos: v.boolean(),
    uploads: v.boolean(),
    months: v.boolean(),
    bytes: v.boolean(),
    grants: v.boolean(),
    favorites: v.boolean(),
    albums: v.boolean(),
    entries: v.boolean(),
  }),
  handler: async (ctx, { place, userId }) => {
    const vaultId = ctx.db.normalizeId("photoVaults", place);

    const [unfinished, photo, month, shard, grant, favorite, album, entry] = await Promise.all([
      vaultId === null
        ? null
        : ctx.db
            .query("photoUploads")
            .withIndex("by_vault_state", (q) => q.eq("vaultId", vaultId))
            .first(),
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
      ctx.db
        .query("photoAlbums")
        .withIndex("by_owner", (q) => q.eq("ownerId", userId))
        .first(),
      ctx.db
        .query("photoAlbumItems")
        .withIndex("by_adder_album", (q) => q.eq("addedBy", userId))
        .first(),
    ]);

    return {
      place: (await ctx.db.get(place)) !== null,
      vault: (await vaultOf(ctx.db, userId)) !== null,
      photos: photo !== null,
      uploads: unfinished !== null,
      months: month !== null,
      bytes: shard !== null,
      grants: grant !== null,
      favorites: favorite !== null,
      albums: album !== null,
      entries: entry !== null,
    };
  },
});

/**
 * An album as it is stored: its details' ID and count, null once they are gone, how many entries it
 * has, its first entries, and the grants on it.
 */
export const album = internalQuery({
  args: { albumId: v.id("photoAlbums") },
  returns: v.object({
    detailsId: v.union(v.id("photoAlbumDetails"), v.null()),
    count: v.union(v.number(), v.null()),
    entries: v.number(),
    first: v.array(
      v.object({
        id: v.id("photoAlbumItems"),
        photoId: v.id("photos"),
        addedBy: v.id("users"),
        takenAt: v.number(),
        addedAt: v.number(),
      }),
    ),
    grants: v.array(v.object({ id: v.id("grants"), principal: v.string(), level: v.string() })),
  }),
  handler: async (ctx, { albumId }) => {
    const [row, entries, grants] = await Promise.all([
      detailsOf(ctx.db, albumId),
      ctx.db
        .query("photoAlbumItems")
        .withIndex("by_album_taken", (q) => q.eq("albumId", albumId))
        .take(ALBUM_MAX + 1),
      ctx.db
        .query("grants")
        .withIndex("by_resource_principal", (q) =>
          q.eq("resourceType", "photoAlbum").eq("resourceId", albumId),
        )
        .take(SEED_MAX),
    ]);

    return {
      detailsId: row?._id ?? null,
      count: row?.count ?? null,
      entries: entries.length,
      first: entries
        .slice(0, SEED_MAX)
        .map(({ _id, photoId, addedBy, takenAt, _creationTime }) => ({
          id: _id,
          photoId,
          addedBy,
          takenAt,
          addedAt: _creationTime,
        })),
      grants: grants.map(({ _id, principal, level }) => ({ id: _id, principal, level })),
    };
  },
});

/** Photos one `fill` adds. */
const FILL_BATCH = 2000;

/**
 * Puts up to 2,000 photos of a place's timeline taken after `after` into an album, and answers the
 * date of the last, or null once there are no more. Their dates must differ.
 */
export const fill = internalMutation({
  args: { albumId: v.id("photoAlbums"), place: placeId, after: v.number() },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, { albumId, place, after }) => {
    const row = await ctx.db.get(albumId);

    if (row === null) throw new Error(`No album ${albumId}`);

    const photos = await ctx.db
      .query("photos")
      .withIndex("by_place_shelf_taken", (q) =>
        q.eq("place", place).eq("shelf", "timeline").gt("takenAt", after),
      )
      .take(FILL_BATCH);

    const last = photos.at(-1);

    if (last === undefined) return null;

    await addEntries(ctx.db, albumId, row.ownerId, photos);

    return last.takenAt;
  },
});

/** Runs one batch of what a deleted account's cleanup does for photos, and schedules nothing. */
export const purgeBatch = internalMutation({
  args: { userId: v.id("users") },
  returns: v.boolean(),
  handler: async (ctx, { userId }) => (await purgeUserPhotosBatch(ctx, userId)).done,
});

/** Runs one batch of what deletes a vault's trash, answers the next, and schedules nothing. */
export const trashBatch = internalMutation({
  args: trashStep,
  returns: v.union(trashStep, v.null()),
  handler: (ctx, given) => purgeTrashStep(ctx, given),
});

// SAFETY: a type predicate, not checked by the compiler. Convex checked the arguments of the call as
// it was scheduled, and `returns` below checks them again.
const isNoted = (given: unknown): given is { lived: number } =>
  given instanceof Object && "lived" in given;

/**
 * What the trash's clock said when each hourly note to come was scheduled, with the whole minutes
 * each was to wait, the newest first.
 */
export const trashNotes = internalQuery({
  args: {},
  returns: v.array(v.object({ lived: v.number(), minutes: v.number() })),
  handler: async (ctx) => {
    const calls = await ctx.db.system.query("_scheduled_functions").order("desc").take(1000);

    return calls
      .filter(({ name, state }) => name === "photos/trash.js:noteTime" && state.kind === "pending")
      .flatMap(({ args, scheduledTime, _creationTime }) =>
        args.filter(isNoted).map(({ lived }) => ({
          lived,
          minutes: Math.round((scheduledTime - _creationTime) / 60_000),
        })),
      );
  },
});

/**
 * Has the trash's clock name an hourly note that comes `ms` from now and carries `lived`, and
 * answers it. One that carries 0 ends as it comes, as the clock never said that.
 */
export const nameNote = internalMutation({
  args: { lived: v.number(), ms: v.number() },
  returns: v.id("_scheduled_functions"),
  handler: (ctx, note): Promise<Id<"_scheduled_functions">> => nameTrashNote(ctx, note),
});

/** The trash's clock as it is stored, null before there is one. */
export const trashState = internalQuery({
  args: {},
  returns: v.union(
    v.object({
      id: v.id("photoTrash"),
      notedAt: v.number(),
      lived: v.number(),
      from: v.number(),
      run: v.union(v.string(), v.null()),
      wanted: v.boolean(),
      note: v.id("_scheduled_functions"),
    }),
    v.null(),
  ),
  handler: async (ctx) => {
    const row = await ctx.db.query("photoTrash").first();

    if (row === null) return null;

    const { _id, _creationTime, ...state } = row;

    return { id: _id, ...state };
  },
});

/** The vaults of a person, in the order a run starts them, with when each was last emptied. */
export const vaultsOf = internalQuery({
  args: { ownerId: v.id("users") },
  returns: v.array(v.object({ id: v.id("photoVaults"), emptiedAt: v.union(v.number(), v.null()) })),
  handler: async (ctx, { ownerId }) =>
    (
      await ctx.db
        .query("photoVaults")
        .withIndex("by_owner", (q) => q.eq("ownerId", ownerId))
        .take(SEED_MAX)
    ).map(({ _id, emptiedAt = null }) => ({ id: _id, emptiedAt })),
});

/** When a photo was put in the trash, by the trash's clock. */
export const trashedAt = internalQuery({
  args: { photoId: v.id("photos") },
  returns: v.number(),
  handler: async (ctx, { photoId }) => {
    const photo = await ctx.db.get(photoId);

    if (photo?.shelf !== "trash") throw new Error(`${photoId} is not in the trash`);

    return photo.trashedAt;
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
