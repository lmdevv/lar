import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { purgeStep } from "../core/scans";
import type { PurgeScope } from "../core/scans";
import { isVaultPhoto } from "./life";
import type { CountedShelf } from "./life";
import { photosAfter, photosLeft } from "./walk";
import type { Passed } from "./walk";
import { DROPPED_MAX, dropPhotos } from "./write";

/** Where a library's purge goes next; `more` is false once nothing is left to delete. */
interface PurgeNext {
  readonly cursor: string | null;
  readonly more: boolean;
}

const draining = (
  db: DatabaseReader,
  libraryId: Id<"libraries">,
): Promise<ReadonlyArray<Doc<"photos">>> =>
  db
    .query("photos")
    .withIndex("by_place_shelf_taken", (q) => q.eq("place", libraryId).eq("shelf", "purging"))
    .take(DROPPED_MAX);

const leaves = (scope: PurgeScope, photo: Doc<"photos">): boolean =>
  isVaultPhoto(photo) || !scope.keeps(photo.source.path);

const SHELVES: ReadonlyArray<CountedShelf> = ["timeline", "archive", "trash", "missing", "clip"];

const DIVIDER = "|";

const cursorOf = ({ shelf, takenAt, tie }: Passed): string => [shelf, takenAt, tie].join(DIVIDER);

/**
 * Where a cursor `cursorOf` wrote stands.
 *
 * @throws Error on any other text, which only a defect passes on.
 */
const passedBy = (cursor: string): Passed => {
  const [named, date, tie] = cursor.split(DIVIDER);
  const shelf = SHELVES.find((one) => one === named);
  const takenAt = Number(date);

  if (shelf === undefined || !Number.isSafeInteger(takenAt) || tie === undefined) {
    throw new Error(`${cursor} is not where a purge of photos stopped`);
  }

  return { shelf, takenAt, tie };
};

/** The last of `photos` that was on a shelf, where the next page starts. */
const passedLast = (photos: ReadonlyArray<Doc<"photos">>): Passed | null => {
  const last = photos.at(-1);

  return last === undefined || last.shelf === "purging"
    ? null
    : { shelf: last.shelf, takenAt: last.takenAt, tie: last.tie };
};

/**
 * One page of the photos purge, up to `DROPPED_MAX` photos. Once the library is gone every photo
 * goes, so each page starts from the first one left. Until then a page finishes what an earlier one
 * left `purging`, then reads on from `cursor` and deletes the photos no folder of the library keeps.
 * The writer keeps those from moving behind the cursor (`movePhotos`), so one walk meets them all.
 */
export const photosPage = (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  libraryId: Id<"libraries">,
  cursor: string | null,
): Promise<PurgeNext> =>
  purgeStep<PurgeNext>(ctx, libraryId, async (scope) => {
    if (scope.gone) {
      const photos = await photosLeft(ctx.db, libraryId, DROPPED_MAX);
      const { added, removed } = await dropPhotos(ctx, photos);

      return { value: { cursor: null, more: photos.length > 0 }, added, removed };
    }

    const left = await draining(ctx.db, libraryId);

    if (left.length > 0) {
      const { added, removed } = await dropPhotos(ctx, left);

      return { value: { cursor, more: true }, added, removed };
    }

    const found = await photosAfter(
      ctx.db,
      libraryId,
      cursor === null ? null : passedBy(cursor),
      DROPPED_MAX,
    );

    const { added, removed, done } = await dropPhotos(
      ctx,
      found.filter((photo) => leaves(scope, photo)),
    );

    const last = passedLast(found);

    return {
      value: {
        cursor: last === null ? cursor : cursorOf(last),
        more: found.length === DROPPED_MAX || !done,
      },
      added,
      removed,
    };
  });

/** The photos purge hook (ADR 0024): `photosPage` until nothing is left to delete. */
export const photos = internalMutation({
  args: { libraryId: v.id("libraries"), cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { libraryId, cursor }) => {
    const next = await photosPage(ctx, libraryId, cursor);

    if (next.more) {
      await ctx.scheduler.runAfter(0, internal.photos.purge.photos, {
        libraryId,
        cursor: next.cursor,
      });
    }

    return null;
  },
});
