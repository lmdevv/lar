import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { readsOf } from "../movies/reads";
import type { Reads } from "../movies/reads";
import { pictureSeals } from "./renditions";
import { isFavorite } from "./write";

/** What a tile reads besides its photo: whether it is the caller's favorite. */
export const TILE_READS: Reads = readsOf(1, 1);

/** Who a photo is shown to: seals open it for their session alone. */
type Viewer = Pick<Caller, "userId" | "sessionId">;

/** A photo's tile, given whether it is the caller's favorite. */
export const tileOf = async (viewer: Viewer, photo: Doc<"photos">, favorite: boolean) => ({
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
  seals: await pictureSeals(viewer.sessionId, photo),
});

/** A photo's tile for `viewer`. */
export const tileFor = async (db: DatabaseReader, viewer: Viewer, photo: Doc<"photos">) =>
  tileOf(viewer, photo, await isFavorite(db, viewer.userId, photo._id));
