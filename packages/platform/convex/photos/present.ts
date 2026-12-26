import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { readsOf } from "../movies/reads";
import type { Reads } from "../movies/reads";
import { isFavorite } from "./write";

/** What a tile reads besides its photo: whether it is the caller's favorite. */
export const TILE_READS: Reads = readsOf(1, 1);

/** A photo's tile, given whether it is the caller's favorite. */
export const tileOf = (photo: Doc<"photos">, favorite: boolean) => ({
  id: photo._id,
  version: photo.version,
  takenAt: photo.takenAt,
  kind: photo.kind,
  width: photo.width,
  height: photo.height,
  durationMs: photo.durationMs,
  blur: photo.blur,
  favorite,
  state: photo.state,
});

/** A photo's tile for `userId`. */
export const tileFor = async (db: DatabaseReader, userId: Id<"users">, photo: Doc<"photos">) =>
  tileOf(photo, await isFavorite(db, userId, photo._id));
