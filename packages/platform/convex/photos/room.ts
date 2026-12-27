import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { isVaultPhoto } from "./life";
import type { VaultPhoto } from "./life";
import { bytesIn, vaultOf } from "./write";

/**
 * How much room a person's vault takes, and how much it may (ADR 0032): the originals in it, on every
 * shelf, and all of what its unfinished uploads are to bring. The first is the vault's running count
 * and the second a few rows, so an upload to a vault of any size costs the same to decide.
 */

/** Unfinished uploads one vault may have, which bounds what adding them all up reads. */
export const OPEN_MAX = 100;

/** The unfinished uploads of a vault. */
export const openUploads = (
  db: DatabaseReader,
  vaultId: Id<"photoVaults">,
): Promise<ReadonlyArray<Doc<"photoUploads">>> =>
  db
    .query("photoUploads")
    .withIndex("by_vault_state", (q) => q.eq("vaultId", vaultId).eq("state.kind", "open"))
    .take(OPEN_MAX);

/** The photo of a vault whose original has this hash, on any shelf, unless it is being deleted. */
export const photoWith = async (
  db: DatabaseReader,
  vaultId: Id<"photoVaults">,
  sha256: string,
): Promise<VaultPhoto | null> => {
  const found = await db
    .query("photos")
    .withIndex("by_place_sha", (q) => q.eq("place", vaultId).eq("source.sha256", sha256))
    .collect();

  return found.filter(isVaultPhoto).find((photo) => photo.shelf !== "purging") ?? null;
};

/**
 * Whether an upload of `bytes` with the hash of `photo` is only to take the place of its original,
 * which is gone, so it takes no more room. The same file has the same size: one that names another
 * size is not that file, and counts as any new one does.
 */
export const isRepair = (photo: VaultPhoto | null, bytes: number): boolean =>
  photo !== null && photo.bytes === bytes;

/**
 * The bytes a vault takes, with `open` its unfinished uploads. One of those counts whole from its
 * start, however much of it arrived, so what is let in always fits at its end.
 */
export const usedBytes = async (
  db: DatabaseReader,
  vaultId: Id<"photoVaults">,
  open: ReadonlyArray<Doc<"photoUploads">>,
): Promise<number> => {
  const [held, ...brought] = await Promise.all([
    bytesIn(db, vaultId),
    ...open.map(async ({ sha256, bytes }) =>
      sha256 !== null && isRepair(await photoWith(db, vaultId, sha256), bytes) ? 0 : bytes,
    ),
  ]);

  return brought.reduce((sum, bytes) => sum + bytes, held);
};

/** The most bytes the vault of `person` may take; null when only the disk is the limit. */
export const limitOf = (person: Doc<"users"> | null): number | null =>
  person?.kind === "person" ? (person.photoLimitBytes ?? null) : null;

/** What the photos of `person` take and may take, alike for no vault and for an empty one. */
export const roomOf = async (
  db: DatabaseReader,
  person: Doc<"users">,
): Promise<{ readonly usedBytes: number; readonly limitBytes: number | null }> => {
  const vault = await vaultOf(db, person._id);

  return {
    usedBytes:
      vault === null ? 0 : await usedBytes(db, vault._id, await openUploads(db, vault._id)),
    limitBytes: limitOf(person),
  };
};
