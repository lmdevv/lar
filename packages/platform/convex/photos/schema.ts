import { defineTable } from "convex/server";
import type { TableDefinition } from "convex/server";
import { v } from "convex/values";

import { nullable } from "../movies/validators";
import type { PhotosTableName } from "./tables";

/** What a photo's file was read into, whichever place holds it. */
const factFields = {
  /** Orders photos of one moment: unique across every place, and never changed. */
  tie: v.string(),
  kind: v.union(v.literal("image"), v.literal("video")),
  /**
   * `processing` until the server has read the file, then `ready`, or `failed` when it could not. A
   * photo is on its shelf, listed and counted, in every one of them.
   */
  state: v.union(v.literal("processing"), v.literal("ready"), v.literal("failed")),
  /**
   * The wall-clock time where it was taken, written as if that were UTC, so a photo files under the
   * day its people lived. The writer holds it between 1900 and tomorrow, which bounds the months
   * one place can have.
   */
  takenAt: v.number(),
  /** Minutes ahead of UTC there, or null when the file does not say. */
  takenOffset: nullable(v.number()),
  takenFrom: v.union(v.literal("exif"), v.literal("filename"), v.literal("modified")),
  name: v.string(),
  /** The size of the original file. */
  bytes: v.number(),
  width: nullable(v.number()),
  height: nullable(v.number()),
  durationMs: nullable(v.number()),
  /** A thumbhash in base64, about 25 bytes before it. */
  blur: nullable(v.string()),
  /** Names the pictures made from the file, and changes when they are made again. */
  version: nullable(v.string()),
  /**
   * The `photos.ingest` job that is to read the file, by its payload's `batch`; null when none is.
   * A photo read before keeps its pictures while its changed file waits here. Only that job may
   * say what the file holds, so an earlier one that is still running changes nothing.
   */
  batch: nullable(v.string()),
  /**
   * How many times in a row what the photo waits for failed, while it is to be tried again: reading
   * its file or, once that is done, making the copy of a video.
   */
  tries: v.number(),
  /**
   * Whether the server had no permission to read the file. Giving it changes nothing else of the
   * file, so each scan of the library tries again to open it.
   */
  denied: v.boolean(),
  /** Whether the file changed since the pictures of `version` were made. */
  stale: v.boolean(),
  /** The copy of a video that browsers play, for this version; null for an image. */
  play: nullable(v.union(v.literal("processing"), v.literal("ready"), v.literal("failed"))),
  camera: nullable(
    v.object({
      make: nullable(v.string()),
      model: nullable(v.string()),
      lens: nullable(v.string()),
      aperture: nullable(v.number()),
      exposureSeconds: nullable(v.number()),
      iso: nullable(v.number()),
      focalLengthMm: nullable(v.number()),
    }),
  ),
  position: nullable(v.object({ lat: v.number(), lng: v.number() })),
  /**
   * What an iPhone writes into both files of a Live Photo, the still and its clip; null for any
   * other file. The files of one place with one such id are joined by it (`live.ts`).
   */
  liveId: nullable(v.string()),
  /** The clip that plays in the place of this still, a photo on the shelf `clip`; null for none. */
  clip: nullable(v.id("photos")),
};

const inVault = {
  ...factFields,
  place: v.id("photoVaults"),
  source: v.object({ kind: v.literal("upload"), uploadId: v.string(), sha256: v.string() }),
};

const inLibrary = {
  ...factFields,
  place: v.id("libraries"),
  source: v.object({ kind: v.literal("file"), path: v.string(), mtimeMs: v.number() }),
};

/**
 * A photo as its place and its shelf allow it to be, so a row cannot say it is in the trash of a
 * library, which Lar never writes to, or archived with no time it was. A vault's photo is on the
 * `timeline`, in the `archive`, or in the `trash`; a library's is on the `timeline`, or `missing`
 * while its file is gone. `purging` is the end of both: no read shows the photo, while what points
 * at it is deleted in batches before the row is.
 *
 * `clip` is the shelf of the clips of Live Photos. A video is there exactly while a photo names it as
 * its `clip`, which shows it and says for both where they are: in the archive, in the trash, in
 * albums. Nothing lists what is on it.
 */
const photoDocument = v.union(
  v.object({ ...inVault, shelf: v.literal("timeline") }),
  v.object({ ...inVault, shelf: v.literal("archive"), archivedAt: v.number() }),
  v.object({
    ...inVault,
    shelf: v.literal("trash"),
    trashedAt: v.number(),
    /** When it was archived, for one trashed out of the archive, which a restore puts back there. */
    archivedAt: nullable(v.number()),
  }),
  v.object({ ...inVault, shelf: v.literal("clip") }),
  v.object({ ...inVault, shelf: v.literal("purging") }),
  v.object({ ...inLibrary, shelf: v.literal("timeline") }),
  v.object({ ...inLibrary, shelf: v.literal("missing") }),
  v.object({ ...inLibrary, shelf: v.literal("clip") }),
  v.object({ ...inLibrary, shelf: v.literal("purging") }),
);

/**
 * The photos domain (ADR 0032): each person's vault, every photo in a vault or a photo library, how
 * many each month holds, what each person favors, and albums. `write.ts` is its only writer, and
 * keeps each document within its bound in `fit.ts`.
 */
export const photosTables = {
  /**
   * A person's private photos, at most one row each. The owner's `manage` grant opens it, and no
   * other grant can be made on it. The bytes it holds are a counter, so an upload does not rewrite
   * the row every access check reads.
   */
  photoVaults: defineTable({
    ownerId: v.id("users"),
    /**
     * When its owner last emptied its trash, by the trash's clock. What was put there by then is to
     * be deleted, and what is put there after it gets a later `trashedAt`.
     */
    emptiedAt: v.optional(v.number()),
    /**
     * The latest `trashedAt` that any photo of it ever had, by the trash's clock, also one that left
     * the trash. The next one is later, so no time comes twice. Without it nothing was put in or
     * taken out since there is this field, and `trashedUpTo` finds it.
     */
    lastTrashedAt: v.optional(v.number()),
    /** The time in its trash counts from here at the earliest: when its owner was last let back in. */
    trashFrom: v.optional(v.number()),
  }).index("by_owner", ["ownerId"]),

  photos: defineTable(photoDocument)
    .index("by_place_shelf_taken", ["place", "shelf", "takenAt", "tie"])
    /** A vault's trash by when each photo was put there. */
    .index("by_place_shelf_trashed", ["place", "shelf", "trashedAt"])
    /** A library's photos by their files' paths. */
    .index("by_place_path", ["place", "source.path"])
    /** A vault's photos by the hash of their originals, to find a file it has already. */
    .index("by_place_sha", ["place", "source.sha256"])
    /** The files of a place with one `liveId`, in the order they are paired up in (`live.ts`). */
    .index("by_place_live", ["place", "liveId", "kind", "name", "source.path", "source.sha256"])
    /** The photo whose clip a video is. */
    .index("by_clip", ["clip"])
    /** The photo an upload became, which is the one that names its original. */
    .index("by_upload", ["source.uploadId"])
    /** The photos waiting to be read, by the job that is to read them. */
    .index("by_batch", ["batch"])
    /** The videos whose copy is still to be made. */
    .index("by_play", ["play"]),

  /**
   * How many photos of a place's shelf were taken in one month; no row for none. The clips are counted
   * too, on a shelf no list adds up, so that a purge finds them by month as it does the rest.
   */
  photoMonths: defineTable({
    place: v.union(v.id("photoVaults"), v.id("libraries")),
    shelf: v.union(
      v.literal("timeline"),
      v.literal("archive"),
      v.literal("trash"),
      v.literal("missing"),
      v.literal("clip"),
    ),
    /** The year and month, such as `2024-07`. */
    month: v.string(),
    count: v.number(),
  }).index("by_place_shelf_month", ["place", "shelf", "month"]),

  /** A person's favorite, with the photo's date and tie, so their list is in the photos' order. */
  photoFavorites: defineTable({
    userId: v.id("users"),
    photoId: v.id("photos"),
    takenAt: v.number(),
    tie: v.string(),
  })
    .index("by_user_taken", ["userId", "takenAt", "tie"])
    .index("by_user_photo", ["userId", "photoId"])
    .index("by_photo", ["photoId"]),

  /**
   * A person's album, shared as a playlist is, by grants on the type `photoAlbum`. The row never
   * changes, since every read of the album's photos depends on it.
   */
  photoAlbums: defineTable({ ownerId: v.id("users") }).index("by_owner", ["ownerId"]),

  /** What changes about an album, one row each, which no read of its photos depends on. */
  photoAlbumDetails: defineTable({
    albumId: v.id("photoAlbums"),
    name: v.string(),
    /** How many entries it has, whoever may see them. */
    count: v.number(),
    /**
     * The latest date a photo had when it was added; null before the first. The search for a cover
     * starts there, so it may be wrong once that photo left or got another date.
     */
    newest: nullable(v.number()),
    updatedAt: v.number(),
  }).index("by_album", ["albumId"]),

  /**
   * A photo in an album, at most once each, with its date and tie, so the album is in the photos'
   * order. It gives no one the photo by itself: `lending.ts` decides who sees it.
   */
  photoAlbumItems: defineTable({
    albumId: v.id("photoAlbums"),
    photoId: v.id("photos"),
    addedBy: v.id("users"),
    takenAt: v.number(),
    tie: v.string(),
  })
    .index("by_album_taken", ["albumId", "takenAt", "tie"])
    .index("by_album_photo", ["albumId", "photoId"])
    .index("by_photo", ["photoId"])
    .index("by_adder_album", ["addedBy", "albumId"]),

  /**
   * A file on its way into a vault. Its bytes and how many arrived are on the server's disk, by this
   * row's ID; the row says whose it is, and holds its place on the disk until it is `done`. A done
   * one is the receipt a repeated finish gets.
   */
  photoUploads: defineTable({
    vaultId: v.id("photoVaults"),
    name: v.string(),
    bytes: v.number(),
    /** What the client says the file hashes to; null when it could not tell. */
    sha256: nullable(v.string()),
    /** When the file was last changed where it came from. */
    modifiedAt: v.number(),
    expiresAt: v.number(),
    state: v.union(
      v.object({ kind: v.literal("open") }),
      v.object({
        kind: v.literal("done"),
        photoId: v.id("photos"),
        /** Whether the vault had the photo already. */
        had: v.boolean(),
        /** Whether that took it out of the trash. */
        restored: v.boolean(),
      }),
    ),
  })
    .index("by_state_expiry", ["state.kind", "expiresAt"])
    .index("by_vault_state", ["vaultId", "state.kind"]),

  /** A file or folder in `PHOTOS_DIR` that nothing names since `at`, for the server to delete. */
  photoGarbage: defineTable({ path: v.string(), at: v.number() })
    .index("by_at", ["at"])
    .index("by_path", ["path"]),

  /** Singleton row: the clock that time in every trash is counted on (`trashClock.ts`). */
  photoTrash: defineTable({
    /** When the server was last noted to be up, by its own clock. */
    notedAt: v.number(),
    /** What the trash's clock said then: the time the server was up, from when it was started. */
    lived: v.number(),
    /** Time before this does not count: when the clock started, or a backup was last restored. */
    from: v.number(),
    /** Names the day's run. A batch of any other run stops, and a restore ends the run there is. */
    run: nullable(v.string()),
    /** Whether the day's run was asked for and has started no batches yet. */
    wanted: v.boolean(),
    /** The hourly note that is to come. A database whose note came already is an older one. */
    note: v.id("_scheduled_functions"),
  }),

  /** Singleton row: what the server wrote into its `PHOTOS_DIR` when it first used the folder. */
  photoDisk: defineTable({ diskId: v.string() }),
} satisfies Record<PhotosTableName, TableDefinition>;
