import type { DatabaseReader } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { readsOf } from "../movies/reads";
import type { Reads } from "../movies/reads";
import type { Seen } from "./lending";
import { isVaultPhoto } from "./life";
import { pictureSeals } from "./renditions";
import { isFavorite } from "./write";

/** What a tile reads besides its photo: whether it is the caller's favorite. */
export const TILE_READS: Reads = readsOf(1, 1);

/** Who a photo is shown to: seals open it for their session alone. */
type Viewer = Pick<Caller, "userId" | "sessionId">;

/** The tile of a photo as `viewer` sees it, given whether it is a favorite of theirs. */
export const tileOf = async (viewer: Viewer, { photo, sight }: Seen, favorite: boolean) => ({
  id: photo._id,
  version: photo.version,
  takenAt: photo.takenAt,
  tie: photo.tie,
  // A vault opens to its owner alone, so one seen in its vault is in the viewer's own.
  inVault: sight === "place" && isVaultPhoto(photo),
  kind: photo.kind,
  width: photo.width,
  height: photo.height,
  durationMs: photo.durationMs,
  live: photo.clip !== null,
  blur: photo.blur,
  favorite,
  state: photo.state,
  seals: await pictureSeals(viewer.sessionId, photo),
});

/** A photo's tile for `viewer`. */
export const tileFor = async (db: DatabaseReader, viewer: Viewer, seen: Seen) =>
  tileOf(viewer, seen, await isFavorite(db, viewer.userId, seen.photo._id));
