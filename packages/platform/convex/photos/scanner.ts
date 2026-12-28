import { photoKindOf } from "@lar-media/contracts/photos";
import { v } from "convex/values";
import type { Infer } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { leaseAnswer } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import { inOrder } from "../core/lib/inOrder";
import { paginate } from "../core/lib/paginate";
import { serverMutation } from "../core/lib/serverFacing";
import { withScanLease } from "../core/scans";
import { pathFits } from "../movies/bounds";
import { TABLE_BYTES } from "./fit";
import { fieldsOf, isVaultPhoto, nothingRead } from "./life";
import type { LibraryPhoto, PhotoFields } from "./life";
import { copyVideo, readPhotos } from "./queue";
import type { ToRead } from "./queue";
import { movePhotos } from "./write";
import type { NewPhoto } from "./write";

/**
 * What the server's scan of a photo library calls (ADR 0032): the files the library has now, the
 * ones it found, and the ones it did not. A photo whose file is gone is `missing`, on no timeline,
 * and comes back as it was when the file does.
 */

/** The most files or paths one call takes: two rows read and one written each, at their bound. */
const BATCH_MAX = 256;

/** Photos one `known` call reads: as many as 12 MiB holds at their bound, of the 16 MiB allowed. */
const KNOWN_PAGE = Math.floor((12 * 1024 * 1024) / TABLE_BYTES.photos);

const checkBatch = (count: number): void => {
  if (count > BATCH_MAX) throw new Error(`A batch holds at most ${BATCH_MAX} files; got ${count}`);
};

/**
 * The library's photo of `path`, or null. One being purged is older than any that took its place,
 * and is none.
 */
const photoAt = async (
  db: DatabaseReader,
  libraryId: Id<"libraries">,
  path: string,
): Promise<LibraryPhoto | null> => {
  const newest = await db
    .query("photos")
    .withIndex("by_place_path", (q) => q.eq("place", libraryId).eq("source.path", path))
    .order("desc")
    .first();

  return newest === null || newest.shelf === "purging" || isVaultPhoto(newest) ? null : newest;
};

/** Whether a photo still has to be read and no job is going to. */
const unread = (photo: Doc<"photos">): boolean =>
  photo.state === "processing" && photo.batch === null;

/** Whether a video that was read has no copy and none coming, as its file was gone when one was made. */
const uncopied = (photo: Doc<"photos">): boolean =>
  photo.kind === "video" && photo.state === "ready" && photo.batch === null && photo.play === null;

/**
 * A page of the photos the library lists inside its folders now, missing ones included, from
 * `cursor`, with what a scan compares to find new, changed, and missing files. `from` and `to` bound
 * the page to paths from `from` up to `to`, so the server can read ranges of a large library side by
 * side. Photos of a removed folder are the purge's to delete.
 */
export const known = serverMutation({
  args: {
    lease,
    cursor: v.union(v.string(), v.null()),
    from: v.optional(v.string()),
    to: v.optional(v.string()),
  },
  returns: leaseAnswer(
    v.object({
      files: v.array(
        v.object({
          path: v.string(),
          bytes: v.number(),
          mtimeMs: v.number(),
          missing: v.boolean(),
          unread: v.boolean(),
          denied: v.boolean(),
        }),
      ),
      continueCursor: v.string(),
      isDone: v.boolean(),
    }),
  ),
  handler: (ctx, { lease: held, cursor, from, to }) =>
    withScanLease(ctx, "photos", held, async (scan) => {
      const found = await paginate(
        ctx.db,
        {
          table: "photos",
          index: "by_place_path",
          range: (q) => {
            const library = q.eq("place", scan.library._id);
            const lower = from === undefined ? library : library.gte("source.path", from);

            return to === undefined ? lower : lower.lt("source.path", to);
          },
        },
        { numItems: KNOWN_PAGE, cursor },
      );

      return {
        value: {
          files: found.page.flatMap((photo) => {
            const { source } = photo;

            return source.kind !== "file" || photo.shelf === "purging" || !scan.keeps(source.path)
              ? []
              : [
                  {
                    path: source.path,
                    bytes: photo.bytes,
                    mtimeMs: source.mtimeMs,
                    missing: photo.shelf === "missing",
                    unread: unread(photo) || uncopied(photo),
                    denied: photo.denied,
                  },
                ];
          }),
          continueCursor: found.continueCursor,
          isDone: found.isDone,
        },
        added: 0,
        removed: 0,
      };
    }),
});

const scannedPhoto = v.object({ path: v.string(), bytes: v.number(), mtimeMs: v.number() });

type ScannedPhoto = Infer<typeof scannedPhoto>;

const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * A file's photo before it is read: on the timeline by the date the file was last changed, until
 * the file itself says when it was taken. Null for a file that is no photo by its name.
 */
const fresh = (libraryId: Id<"libraries">, file: ScannedPhoto): NewPhoto | null => {
  const kind = photoKindOf(file.path);

  return kind === null
    ? null
    : {
        kind,
        state: "processing",
        ...nothingRead(file.mtimeMs),
        name: nameOf(file.path),
        bytes: file.bytes,
        place: libraryId,
        source: { kind: "file", path: file.path, mtimeMs: file.mtimeMs },
        shelf: "timeline",
        clip: null,
      };
};

/**
 * What one scanned file comes to: a photo to be read, one that is as it was and is back, or gets its
 * copy, or nothing to write.
 */
type Found =
  | { readonly kind: "read"; readonly photo: ToRead }
  | { readonly kind: "back"; readonly before: LibraryPhoto; readonly after: PhotoFields }
  | null;

const settle = (
  libraryId: Id<"libraries">,
  photo: LibraryPhoto | null,
  file: ScannedPhoto,
  reread: boolean,
): Found => {
  if (photo === null) {
    const after = fresh(libraryId, file);

    return after === null ? null : { kind: "read", photo: { before: null, after } };
  }

  const same = photo.bytes === file.bytes && photo.source.mtimeMs === file.mtimeMs;

  const there = {
    ...fieldsOf(photo),
    place: libraryId,
    bytes: file.bytes,
    source: { kind: "file" as const, path: file.path, mtimeMs: file.mtimeMs },
  };

  const after: PhotoFields =
    photo.shelf === "clip" ? { ...there, shelf: "clip" } : { ...there, shelf: "timeline" };

  // Whether the server may read it by now, only the next scan looks (`photo-scan-job.ts`).
  if (same && photo.denied && photo.shelf === "missing") {
    return { kind: "back", before: photo, after };
  }

  if (!same || reread || unread(photo) || photo.denied) {
    return {
      kind: "read",
      photo: {
        before: photo,
        after: {
          ...after,
          tries: same && !reread ? photo.tries : 0,
          denied: false,
          stale: photo.version !== null && (photo.stale || !same),
          // A copy still to be made would be of the file as it was. One made goes on playing.
          play: photo.play === "processing" ? null : photo.play,
        },
      },
    };
  }

  if (uncopied(photo))
    return { kind: "back", before: photo, after: { ...after, play: "processing" } };

  return photo.shelf === "missing" ? { kind: "back", before: photo, after } : null;
};

/**
 * Writes up to 256 files a scan found, and queues the jobs that read the new and changed ones, and
 * with `reread` every one of them. A photo shown before its file changed keeps its pictures until
 * it is read again. `added` counts photos the library did not show before, without the videos that
 * stopped being shown as they are the clips of photos that are back.
 */
export const upsert = serverMutation({
  args: { lease, files: v.array(scannedPhoto), reread: v.boolean() },
  returns: leaseAnswer(v.object({ added: v.number(), reading: v.number() })),
  handler: (ctx, { lease: held, files, reread }) =>
    withScanLease(ctx, "photos", held, async (scan) => {
      checkBatch(files.length);

      const byPath = new Map(
        files.filter((file) => pathFits(file.path)).map((file) => [file.path, file]),
      );

      scan.admit([...byPath.keys()]);

      const found = await Promise.all(
        [...byPath.values()].map(async (file) =>
          settle(
            scan.library._id,
            await photoAt(ctx.db, scan.library._id, file.path),
            file,
            reread,
          ),
        ),
      );

      const toRead = found.flatMap((one) => (one?.kind === "read" ? [one.photo] : []));

      const back = found.flatMap((one) => (one?.kind === "back" ? [one] : []));
      const { added, removed } = await readPhotos(ctx, toRead, { also: back });

      await inOrder(back, ({ before, after }) => copyVideo(ctx, { ...after, _id: before._id }));

      return {
        value: { added: Math.max(0, added - removed), reading: toRead.length },
        added,
        removed,
      };
    }),
});

/**
 * A photo whose file is gone. A job that was to read it no longer is, so it is read if the file
 * returns, and a copy its video waits for is made then.
 */
const lost = (photo: LibraryPhoto): PhotoFields => ({
  ...fieldsOf(photo),
  place: photo.place,
  source: photo.source,
  shelf: "missing",
  batch: null,
  state: photo.batch === null ? photo.state : "processing",
});

/** Marks the photos of up to 256 paths missing, and answers how many the library showed until now. */
export const missing = serverMutation({
  args: { lease, paths: v.array(v.string()) },
  returns: leaseAnswer(v.object({ marked: v.number() })),
  handler: (ctx, { lease: held, paths }) =>
    withScanLease(ctx, "photos", held, async (scan) => {
      checkBatch(paths.length);

      const photos = await Promise.all(
        [...new Set(scan.admit(paths))].map(async (path) =>
          photoAt(ctx.db, scan.library._id, path),
        ),
      );

      const { added, removed } = await movePhotos(
        ctx,
        photos.flatMap((photo) =>
          photo === null || photo.shelf === "missing"
            ? []
            : [{ before: photo, after: lost(photo) }],
        ),
      );

      return { value: { marked: Math.max(0, removed - added) }, added, removed };
    }),
});
