import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { deleteGrantsBatch } from "../core/permissions/grants";
import { photosLeft } from "./walk";
import { DROPPED_MAX, deleteVault, dropFavoritesOf, dropPhotos, vaultOf } from "./write";

type CleanupCtx = Pick<MutationCtx, "db" | "scheduler">;

/**
 * Whether nothing is left after one batch. It does not say what the batch deleted: an account's
 * cleanup reports its count to admins, who learn neither how many photos a person had nor whether
 * they had a vault (ADR 0032).
 */
interface CleanupStep {
  readonly done: boolean;
}

/** Favorites one batch deletes. */
const FAVORITES_BATCH = 500;

/**
 * Deletes one batch of a vault's photos, on every shelf, with what points at them, and the vault
 * itself with its counts once none is left. Run again from the same vault it goes on where it was.
 */
const purgeVaultStep = async (ctx: CleanupCtx, vaultId: Id<"photoVaults">): Promise<void> => {
  const photos = await photosLeft(ctx.db, vaultId, DROPPED_MAX);

  if (photos.length === 0) await deleteVault(ctx.db, vaultId);
  else await dropPhotos(ctx, photos);
};

/**
 * Deletes one batch of what a deleted account keeps in photos: the vault it owns, with every grant
 * on it, and then its favorites of other people's libraries.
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

  return { done: (await dropFavoritesOf(ctx.db, userId, FAVORITES_BATCH)) < FAVORITES_BATCH };
};
