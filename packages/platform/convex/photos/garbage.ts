import { v } from "convex/values";

import { derivedFolder, versionFolder } from "@lar-media/contracts/photos";

import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { leaseAnswer, withJobLease } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import { paginate } from "../core/lib/paginate";
import { serverMutation } from "../core/lib/serverFacing";
import { dropGarbage } from "./write";

/**
 * What the server's `photos.sweep` job calls (ADR 0032): the folders of `PHOTOS_DIR` that no photo
 * names any more, to delete, and which of them it deleted.
 */

/** How long a folder stays after its photo stopped naming it, for an answer still being sent. */
const GRACE_MS = 10 * 60 * 1000;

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

/** Folders one call answers, each with its photo read. */
const DUE_PAGE = 100;

const isDue = ({ at }: Doc<"photoGarbage">, now: number): boolean => at < now - GRACE_MS;

/** Whether any folder is old enough to delete. */
export const anyDue = async (db: DatabaseReader, now: number): Promise<boolean> => {
  const oldest = await db.query("photoGarbage").withIndex("by_at").first();

  return oldest !== null && isDue(oldest, now);
};

/**
 * Whether a photo still names the folder: its version's, or all of a photo there is. Only a restored
 * backup, which brings back photos and garbage of another time, can make that so.
 */
const named = async (db: DatabaseReader, { path }: Doc<"photoGarbage">): Promise<boolean> => {
  const [, id = "", version] = path.split("/");
  const photoId = db.normalizeId("photos", id);
  const photo = photoId === null ? null : await db.get(photoId);

  return photo !== null && (version === undefined || version === photo.version);
};

/** A page of the folders to delete, from `cursor`; those a photo names are forgotten instead. */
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
      const now = Date.now();

      // No range: a cursor holds only for the range it came from, and what is due moves on.
      const found = await paginate(
        ctx.db,
        { table: "photoGarbage", index: "by_at" },
        { numItems: DUE_PAGE, cursor },
      );

      const old = found.page.filter((row) => isDue(row, now));

      const checked = await Promise.all(
        old.map(async (row) => ({ row, kept: await named(ctx.db, row) })),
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
          continueCursor: found.continueCursor,
          isDone: found.isDone || old.length < found.page.length,
        },
      };
    }),
});

/** Forgets folders the server deleted. */
export const removed = serverMutation({
  args: { lease, ids: v.array(v.id("photoGarbage")) },
  returns: leaseAnswer(v.null()),
  handler: (ctx, { lease: held, ids }) =>
    withJobLease(ctx, ["photos.sweep"], held, async () => {
      if (ids.length > DUE_PAGE) {
        throw new Error(`A call forgets at most ${DUE_PAGE} folders; got ${ids.length}`);
      }

      await dropGarbage(ctx.db, ids);

      return { outcome: "held" as const, value: null };
    }),
});
