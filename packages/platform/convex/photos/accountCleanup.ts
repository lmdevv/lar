import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { deleteGrantsBatch } from "../core/permissions/grants";
import { photosLeft } from "./walk";
import {
  DROPPED_MAX,
  deleteAlbum,
  deleteVault,
  dropEntries,
  dropFavoritesOf,
  dropPhotos,
  dropUploadsOf,
  vaultOf,
} from "./write";

type CleanupCtx = Pick<MutationCtx, "db" | "scheduler">;

/**
 * Whether nothing is left after one batch. It does not say what the batch deleted: an account's
 * cleanup reports its count to admins, who learn neither how many photos a person had nor whether
 * they had a vault (ADR 0032).
 */
interface CleanupStep {
  readonly done: boolean;
}

/** Favorites, or entries of an album, one batch deletes. */
const ROWS_BATCH = 500;

/**
 * Deletes one batch of a vault's photos, on every shelf, with what points at them, then of its
 * uploads, and the vault itself with its counts once none is left. The files of both become
 * garbage. Run again from the same vault it goes on where it was.
 */
const purgeVaultStep = async (ctx: CleanupCtx, vaultId: Id<"photoVaults">): Promise<void> => {
  const photos = await photosLeft(ctx.db, vaultId, DROPPED_MAX);

  if (photos.length > 0) {
    await dropPhotos(ctx, photos);
  } else if ((await dropUploadsOf(ctx.db, vaultId, DROPPED_MAX)) === 0) {
    await deleteVault(ctx.db, vaultId);
  }
};

/**
 * Deletes one batch of an album: its grants, so no one sees it any more, then its entries, and the
 * album itself with the last of them.
 */
const purgeAlbumStep = async (ctx: CleanupCtx, albumId: Id<"photoAlbums">): Promise<void> => {
  const grants = await deleteGrantsBatch(ctx.db, { type: "photoAlbum", id: albumId }, DROPPED_MAX);

  if (!grants.done) return;

  const entries = await ctx.db
    .query("photoAlbumItems")
    .withIndex("by_album_taken", (q) => q.eq("albumId", albumId))
    .take(ROWS_BATCH);

  await dropEntries(ctx.db, entries);

  if (entries.length < ROWS_BATCH) await deleteAlbum(ctx.db, albumId);
};

/**
 * Deletes one batch of what a deleted account keeps in photos: the vault it owns, with every grant
 * on it and every album its photos are in, its own albums, and its favorites. The photos of libraries
 * that it added to other people's albums stay in them, as they do when a person leaves an album.
 */
export const purgeUserPhotosBatch = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
): Promise<CleanupStep> => {
  const vault = await vaultOf(ctx.db, userId);

  if (vault !== null) {
    const grants = await deleteGrantsBatch(
      ctx.db,
      { type: "photoVault", id: vault._id },
      DROPPED_MAX,
    );

    if (grants.done) await purgeVaultStep(ctx, vault._id);

    return { done: false };
  }

  const album = await ctx.db
    .query("photoAlbums")
    .withIndex("by_owner", (q) => q.eq("ownerId", userId))
    .first();

  if (album !== null) {
    await purgeAlbumStep(ctx, album._id);

    return { done: false };
  }

  return { done: (await dropFavoritesOf(ctx.db, userId, ROWS_BATCH)) < ROWS_BATCH };
};
