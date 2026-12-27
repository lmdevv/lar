import { photoVersion } from "@lar-media/contracts/photos";
import { v } from "convex/values";
import type { Infer } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { foldersOf } from "../core/folders";
import { endHeld, leaseAnswer, withJobLease } from "../core/jobs/held";
import type { LeaseAnswer } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import type { JobCtx } from "../core/jobs/store";
import { serverMutation } from "../core/lib/serverFacing";
import { withLibraryItems } from "../core/scans";
import { nullable } from "../movies/validators";
import { isWaiting, namedVersions } from "./garbage";
import { fieldsOf, modifiedAt } from "./life";
import type { PhotoFields } from "./life";
import { closed, copyVideo, holdsFor, tryAgain } from "./queue";
import { movePhotos } from "./write";
import type { Moved } from "./write";

/**
 * What the server's `photos.ingest` job calls (ADR 0032): the photos it is to read, and what came
 * of each, saved one at a time, so a photo that cannot be read keeps no other from being shown. A
 * photo takes a reading only from the job its `batch` names, so one that changed, went missing, or
 * was queued again since takes none from a job that began before.
 */

/** Where the original of a photo is, and what the core knows of it. */
export const photoToRead = v.object({
  photoId: v.id("photos"),
  name: v.string(),
  bytes: v.number(),
  modifiedAt: v.number(),
  source: v.union(
    v.object({
      kind: v.literal("file"),
      path: v.string(),
      mtimeMs: v.number(),
      folders: v.array(v.string()),
    }),
    v.object({ kind: v.literal("upload"), vaultId: v.string(), uploadId: v.string() }),
  ),
});

/** `photo` as a job reads it; `folders` are those of the library that holds it. */
export const toRead = (
  photo: Doc<"photos">,
  folders: ReadonlyArray<string>,
): Infer<typeof photoToRead> => ({
  photoId: photo._id,
  name: photo.name,
  bytes: photo.bytes,
  modifiedAt: modifiedAt(photo),
  source:
    photo.source.kind === "file"
      ? { ...photo.source, folders: [...folders] }
      : { kind: "upload", vaultId: photo.place, uploadId: photo.source.uploadId },
});

/** The folders of the library a job reads from; none for a vault. */
export const foldersFor = (
  db: DatabaseReader,
  libraryId: Id<"libraries"> | null,
): Promise<ReadonlyArray<string>> =>
  libraryId === null ? Promise.resolve([]) : foldersOf(db, libraryId);

/**
 * What the held job is to read, in the order it reads it:
 *
 * - `photos`: those that wait for this job.
 * - `named`: the versions people may be looking at of each photo there is (`namedVersions`), whether
 *   it still waits for this job or not, so the server can delete what an earlier attempt left.
 * - `gone`: those that were deleted, but for the ones whose folder `photos.sweep` is still to delete.
 */
export const target = serverMutation({
  args: { lease },
  returns: leaseAnswer(
    v.object({
      photos: v.array(photoToRead),
      named: v.array(v.object({ photoId: v.id("photos"), versions: v.array(v.string()) })),
      gone: v.array(v.id("photos")),
    }),
  ),
  handler: (ctx, { lease: held }) =>
    withJobLease(ctx, ["photos.ingest"], held, async ({ payload }) => {
      const folders = await foldersFor(ctx.db, payload.libraryId);

      const found = await Promise.all(
        payload.photoIds.map(async (id) => ({
          id,
          photo: await ctx.db.get(id),
          isWaiting: await isWaiting(ctx.db, id),
        })),
      );

      const kept = found.flatMap(({ photo }) => (photo === null ? [] : [photo]));

      return {
        outcome: "held" as const,
        value: {
          photos: kept.flatMap((photo) =>
            photo.batch === payload.batch ? [toRead(photo, folders)] : [],
          ),
          named: await Promise.all(
            kept.map(async (photo) => ({
              photoId: photo._id,
              versions: [...(await namedVersions(ctx.db, photo))],
            })),
          ),
          gone: found.flatMap((one) => (one.photo === null && !one.isWaiting ? [one.id] : [])),
        },
      };
    }),
});

const facts = v.object({
  kind: v.union(v.literal("image"), v.literal("video")),
  takenAt: v.number(),
  takenOffset: nullable(v.number()),
  takenFrom: v.union(v.literal("exif"), v.literal("filename"), v.literal("modified")),
  width: v.number(),
  height: v.number(),
  durationMs: nullable(v.number()),
  blur: v.string(),
  camera: nullable(
    v.object({
      make: nullable(v.string()),
      model: nullable(v.string()),
      lens: nullable(v.string()),
    }),
  ),
  position: nullable(v.object({ lat: v.number(), lng: v.number() })),
  liveId: nullable(v.string()),
});

/** A photo as its file was read, with the pictures of `version`. */
const readAs = (
  photo: Doc<"photos">,
  { camera, ...read }: Infer<typeof facts>,
  version: string,
): PhotoFields => ({
  ...fieldsOf(photo),
  ...read,
  camera:
    camera === null
      ? null
      : { ...camera, aperture: null, exposureSeconds: null, iso: null, focalLengthMm: null },
  state: "ready",
  version,
  batch: null,
  tries: 0,
  denied: false,
  stale: false,
  play: read.kind === "video" ? "processing" : null,
});

/** Moves the item count of a library, null for a vault, by what a write did with its photos. */
const countedIn = async (
  ctx: JobCtx,
  libraryId: Id<"libraries"> | null,
  write: () => Promise<Moved>,
): Promise<void> => {
  if (libraryId === null) await write();
  else await withLibraryItems(ctx, libraryId, async () => ({ ...(await write()), value: null }));
};

/**
 * Saves what came of reading one photo of the held job, and answers whether the photo took it: a
 * photo another job reads now, or that is gone or in a folder its library let go of, does not, and
 * its new pictures are the server's to delete.
 *
 * - `ready`: the photo shows this attempt's version, and a video's copy is queued. The two files of
 *   a Live Photo become one photo as the second of them is read (`live.ts`).
 * - `failed`: this try failed. The photo is tried three times in all (`tryAgain`), and then not
 *   until its file changes.
 * - `denied`: the server has no permission to read a library's file. The photo is as `closed` makes
 *   it, with no more tries, until a scan can open the file.
 * - `left`: a library's file changed or went away meanwhile; the library's next scan reads it.
 */
export const commit = serverMutation({
  args: {
    lease,
    photoId: v.id("photos"),
    reading: v.union(
      v.object({ outcome: v.literal("ready"), facts }),
      v.object({ outcome: v.literal("failed") }),
      v.object({ outcome: v.literal("denied") }),
      v.object({ outcome: v.literal("left") }),
    ),
  },
  returns: leaseAnswer(v.object({ taken: v.boolean() })),
  handler: (ctx, { lease: held, photoId, reading }) =>
    withJobLease(ctx, ["photos.ingest"], held, async ({ payload }) => {
      const photo = await ctx.db.get(photoId);

      if (photo?.batch !== payload.batch || !(await holdsFor(ctx.db, payload.libraryId))(photo)) {
        return { outcome: "held" as const, value: { taken: false } };
      }

      const { libraryId } = payload;

      if (reading.outcome === "failed") {
        await countedIn(ctx, libraryId, () => tryAgain(ctx, photo));
      } else if (reading.outcome === "denied") {
        await countedIn(ctx, libraryId, () =>
          movePhotos(ctx, [{ before: photo, after: closed(photo) }]),
        );
      } else if (reading.outcome === "ready") {
        const after = readAs(photo, reading.facts, photoVersion(payload.batch, held.attempt));

        await countedIn(ctx, libraryId, () => movePhotos(ctx, [{ before: photo, after }]));
        await copyVideo(ctx, { ...after, _id: photoId });
      } else {
        await movePhotos(ctx, [
          { before: photo, after: { ...fieldsOf(photo), state: "processing", batch: null } },
        ]);
      }

      return { outcome: "held" as const, value: { taken: true } };
    }),
});

/**
 * Puts the held photo job back when the server itself cannot do the work, such as while its disk is
 * full, and pauses its kind for `pauseMs`. No photo loses a try to it.
 */
export const hold = serverMutation({
  args: { lease, pauseMs: v.number() },
  returns: leaseAnswer(v.null()),
  handler: (ctx, { lease: held, pauseMs }) =>
    withJobLease(
      ctx,
      ["photos.ingest", "photos.video"],
      held,
      async (): Promise<LeaseAnswer<null>> => {
        await endHeld(ctx, held, {
          outcome: "deferred",
          error:
            "The server cannot work on photos now: its photos disk is full or not mounted, or a tool does not run",
          pauseMs,
        });

        return { outcome: "held", value: null };
      },
    ),
});
