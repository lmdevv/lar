import {
  UNUSED_KEPT_MS,
  derivedFolder,
  uploadedFile,
  versionFolder,
} from "@lar-media/contracts/photos";
import { v } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { leaseAnswer, withJobLease } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import { paginate } from "../core/lib/paginate";
import { serverMutation } from "../core/lib/serverFacing";
import { BEFORE_ALL, stretchBelow } from "./stretch";
import { dropGarbage } from "./write";

/**
 * What the server's `photos.sweep` job calls (ADR 0032): the files and folders of `PHOTOS_DIR` that
 * nothing names any more, to delete, and which of them it deleted.
 */

/**
 * The most versions `namedVersions` answers, the newest: many times what a photo is read in the ten
 * minutes and the hour's sweep that a folder waits.
 */
const NAMED_MAX = 64;

/**
 * The versions of a photo that someone may still be looking at: the one it shows, and those it showed
 * whose folders wait to be deleted. The server may delete any other at once.
 */
export const namedVersions = async (
  db: DatabaseReader,
  photo: Doc<"photos">,
): Promise<ReadonlyArray<string>> => {
  const waiting = await db
    .query("photoGarbage")
    .withIndex("by_path", (q) =>
      q.gt("path", versionFolder(photo._id, "")).lt("path", versionFolder(photo._id, "~")),
    )
    .order("desc")
    .take(NAMED_MAX);

  const showed = waiting.map(({ path }) => path.slice(versionFolder(photo._id, "").length));

  return photo.version === null ? showed : [photo.version, ...showed];
};

/** Whether all of a deleted photo's folder waits to be deleted. */
export const isWaiting = async (db: DatabaseReader, id: Id<"photos">): Promise<boolean> =>
  (await db
    .query("photoGarbage")
    .withIndex("by_path", (q) => q.eq("path", derivedFolder(id)))
    .first()) !== null;

/** Paths one call answers, each with what may name it read. */
const DUE_PAGE = 100;

/** Paths of a stretch, when there are more: a few pages, since each search for one costs reads. */
const STRETCH_LEAST = 5 * DUE_PAGE;

/** The latest `at` that is old enough to delete. */
const dueAt = (now: number): number => now - UNUSED_KEPT_MS - 1;

/** The stretch that ends at `through` and holds the newest `enough` paths up to there. */
const pathsBelow = (db: DatabaseReader, through: number, enough: number) =>
  stretchBelow<Doc<"photoGarbage">>(through, {
    enough,
    newest: (span, count) =>
      db
        .query("photoGarbage")
        .withIndex("by_at", (q) => q.gt("at", span.after).lte("at", span.through))
        .order("desc")
        .take(count),
    timeOf: ({ at }) => at,
  });

/** Whether any path is old enough to delete. */
export const anyDue = async (db: DatabaseReader, now: number): Promise<boolean> =>
  (await pathsBelow(db, dueAt(now), 1)).rows.length > 0;

/**
 * Where a sweep stands: in the stretch of paths after `after` up to `through`, at Convex's cursor
 * `inner`, which holds only for that range; or, with `after` null, before the stretch that ends at
 * `through`.
 */
interface Passed {
  readonly through: number;
  readonly after: number | null;
  readonly inner: string | null;
}

const cursorOf = ({ through, after, inner }: Passed): string =>
  [through, after ?? "", inner ?? ""].join(":");

const passedOf = (cursor: string): Passed => {
  const [through, after = "", ...inner] = cursor.split(":");

  return {
    through: Number(through),
    after: after === "" ? null : Number(after),
    inner: inner.join(":") || null,
  };
};

const photoNames = async (db: DatabaseReader, path: string): Promise<boolean> => {
  const [, id = "", version] = path.split("/");
  const photoId = db.normalizeId("photos", id);
  const photo = photoId === null ? null : await db.get(photoId);

  return photo !== null && (version === undefined || version === photo.version);
};

/**
 * Whether something still names the path: for an upload's file the upload while it is open, or the
 * photo it became, whatever shelf that is on; for what was made of a photo, the photo by its
 * version, or all of it by a photo there is. Only a restored backup, which brings back rows and
 * garbage of another time, can make that so.
 */
const named = async (db: DatabaseReader, { path }: Doc<"photoGarbage">): Promise<boolean> => {
  const file = uploadedFile(path);

  if (file === null) return photoNames(db, path);

  const uploadId = db.normalizeId("photoUploads", file.uploadId);
  const upload = uploadId === null ? null : await db.get(uploadId);

  if (upload?.state.kind === "open") return true;

  const photo = await db
    .query("photos")
    .withIndex("by_upload", (q) => q.eq("source.uploadId", file.uploadId))
    .first();

  return file.kind === "original" && photo !== null;
};

/** A page of the paths to delete, from `cursor`; those something names are forgotten instead. */
export const due = serverMutation({
  args: { lease, cursor: v.union(v.string(), v.null()) },
  returns: leaseAnswer(
    v.object({
      unused: v.array(v.object({ id: v.id("photoGarbage"), path: v.string() })),
      continueCursor: v.string(),
      isDone: v.boolean(),
    }),
  ),
  handler: (ctx, { lease: held, cursor }) =>
    withJobLease(ctx, ["photos.sweep"], held, async () => {
      const passed =
        cursor === null
          ? { through: dueAt(Date.now()), after: null, inner: null }
          : passedOf(cursor);

      const { through, inner } = passed;
      const after = passed.after ?? (await pathsBelow(ctx.db, through, STRETCH_LEAST)).after;

      const found = await paginate(
        ctx.db,
        {
          table: "photoGarbage",
          index: "by_at",
          range: (q) => q.gt("at", after).lte("at", through),
        },
        { numItems: DUE_PAGE, cursor: inner },
      );

      const checked = await Promise.all(
        found.page.map(async (row) => ({ row, kept: await named(ctx.db, row) })),
      );

      await dropGarbage(
        ctx.db,
        checked.flatMap(({ row, kept }) => (kept ? [row._id] : [])),
      );

      return {
        outcome: "held" as const,
        value: {
          unused: checked.flatMap(({ row, kept }) =>
            kept ? [] : [{ id: row._id, path: row.path }],
          ),
          continueCursor: cursorOf(
            found.isDone
              ? { through: after, after: null, inner: null }
              : { through, after, inner: found.continueCursor },
          ),
          isDone: found.isDone && after === BEFORE_ALL,
        },
      };
    }),
});

/** Forgets paths the server deleted. */
export const removed = serverMutation({
  args: { lease, ids: v.array(v.id("photoGarbage")) },
  returns: leaseAnswer(v.null()),
  handler: (ctx, { lease: held, ids }) =>
    withJobLease(ctx, ["photos.sweep"], held, async () => {
      if (ids.length > DUE_PAGE) {
        throw new Error(`A call forgets at most ${DUE_PAGE} paths; got ${ids.length}`);
      }

      await dropGarbage(ctx.db, ids);

      return { outcome: "held" as const, value: null };
    }),
});
