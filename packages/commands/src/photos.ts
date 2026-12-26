import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import type { Validator } from "convex/values";

import { mutation, query } from "./command.ts";
import type { Command } from "./command.ts";

const nullable = <T, FieldPaths extends string>(validator: Validator<T, "required", FieldPaths>) =>
  v.union(validator, v.null());

/** Where a photo lives, which decides who sees it: a person's own vault, or a photo library. */
const place = v.union(v.id("photoVaults"), v.id("libraries"));

/**
 * The shelves a person browses. `timeline` is every photo neither archived nor in the trash;
 * `archive` keeps photos out of the timeline. Only photos in a vault can be archived or in the
 * trash, since a library shows its folder as it is.
 */
const shelf = v.union(v.literal("timeline"), v.literal("archive"), v.literal("trash"));

/**
 * What a photo's row in a grid needs. `takenAt` is the wall-clock time where it was taken, written
 * as if that were UTC, so a holiday photo files under the day its people lived. A photo the server
 * has not read yet is `processing`, and one it could not read is `failed`; either has no size,
 * blur, or version.
 */
const tile = v.object({
  id: v.id("photos"),
  /** Names the pictures made from the file, and changes when they are made again. */
  version: nullable(v.string()),
  takenAt: v.number(),
  kind: v.union(v.literal("image"), v.literal("video")),
  /** Size in pixels as it is shown, after any rotation. */
  width: nullable(v.number()),
  height: nullable(v.number()),
  /** A video's length; null for an image. */
  durationMs: nullable(v.number()),
  /** A thumbhash in base64, drawn until the picture loads. */
  blur: nullable(v.string()),
  /** Whether it is one of your favorites. */
  favorite: v.boolean(),
  state: v.union(v.literal("processing"), v.literal("ready"), v.literal("failed")),
});

const camera = v.object({
  make: nullable(v.string()),
  model: nullable(v.string()),
  lens: nullable(v.string()),
  /** The aperture as its f-number: 1.8 for f/1.8. */
  aperture: nullable(v.number()),
  exposureSeconds: nullable(v.number()),
  iso: nullable(v.number()),
  focalLengthMm: nullable(v.number()),
});

/** Up to 200 different photos, which the command changes all of or, when it refuses one, none. */
const photoIds = v.array(v.id("photos"));

export const photos: ReadonlyArray<Command> = [
  query("photos.vault.get", {
    summary: "Show your private photo vault and the bytes it holds; null before your first upload",
    scope: "photos:read",
    args: {},
    result: nullable(
      v.object({
        id: v.id("photoVaults"),
        /** The size of every original in it, the archive and the trash included. */
        bytes: v.number(),
      }),
    ),
  }),

  query("photos.timeline.months", {
    summary:
      "Count your photos month by month, newest first, over your vault and the photo libraries shared with you, or in one place",
    scope: "photos:read",
    args: { shelf, place: v.optional(place) },
    result: v.array(
      v.object({
        /** The year and month, such as `2024-07`. */
        month: v.string(),
        count: v.number(),
      }),
    ),
  }),
  query("photos.timeline.page", {
    summary:
      "List your photos by the date they were taken, newest first, over your vault and the photo libraries shared with you, or in one place or month",
    scope: "photos:read",
    args: {
      shelf,
      place: v.optional(place),
      /** Only this year and month, such as `2024-07`. */
      month: v.optional(v.string()),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(tile),
  }),

  query("photos.assets.get", {
    summary: "Show a photo: its name, size, camera, where and when it was taken, and its place",
    scope: "photos:read",
    args: { photoId: v.id("photos") },
    result: v.object({
      ...tile.fields,
      /** `missing` is a photo in a library whose file is gone from its folder. */
      shelf: v.union(...shelf.members, v.literal("missing")),
      name: v.string(),
      bytes: v.number(),
      /** Minutes ahead of UTC where it was taken, or null when the file does not say. */
      takenOffset: nullable(v.number()),
      /** What `takenAt` was read from; `filename` and `modified` are guesses. */
      takenFrom: v.union(v.literal("exif"), v.literal("filename"), v.literal("modified")),
      camera: nullable(camera),
      position: nullable(v.object({ lat: v.number(), lng: v.number() })),
      place: v.union(
        v.object({ kind: v.literal("vault"), id: v.id("photoVaults") }),
        v.object({ kind: v.literal("library"), id: v.id("libraries"), name: v.string() }),
      ),
    }),
  }),
  mutation("photos.assets.archive", {
    summary:
      "Archive up to 200 photos in your vault, which keeps them out of the timeline, or bring them back to it",
    does: "edits",
    scope: "photos:edit",
    args: { photoIds, archived: v.boolean() },
    result: v.null(),
  }),
  mutation("photos.assets.trash", {
    summary: "Move up to 200 photos in your vault to the trash, where they can still be restored",
    does: "deletes",
    scope: "photos:edit",
    args: { photoIds },
    result: v.null(),
  }),
  mutation("photos.assets.restore", {
    summary: "Take up to 200 photos out of the trash, back to the timeline or archive they were in",
    does: "edits",
    scope: "photos:edit",
    args: { photoIds },
    result: v.null(),
  }),
  mutation("photos.assets.favorite", {
    summary: "Add up to 200 photos to your favorites, or take them out",
    does: "adds",
    scope: "photos:play",
    args: { photoIds, favorite: v.boolean() },
    result: v.null(),
  }),

  query("photos.favorites.list", {
    summary: "List your favorite photos by the date they were taken, newest first",
    scope: "photos:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(tile),
  }),
];
