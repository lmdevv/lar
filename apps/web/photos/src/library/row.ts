import { versionInAddress } from "@lar-media/contracts/photo-seal";
import type { PlatformSdk } from "@lar-media/sdk/promise";

import type { Tile } from "@/timeline/tile";

/** A photo as every list of the server has it. */
export type PhotoRow = Awaited<
  ReturnType<PlatformSdk["photos"]["favorites"]["list"]>
>["page"][number];

/** A photo's files that a list carries, and all of them for one read alone. */
type Rendition = "thumb" | "preview" | "play" | "original";

/** One file of a photo as a page asks for it; null while the server offers none. */
export const fileOf = (
  { id, version }: Pick<PhotoRow, "id" | "version">,
  rendition: Rendition,
  seal: string | null,
): Tile["thumb"] =>
  seal === null ? null : { photoId: id, version: versionInAddress(version), rendition, seal };

const tiles = new WeakMap<PhotoRow, Tile>();

/** Whether two tiles of {@link tileOf} say the same, whose fields are in one order. */
const isSame = (one: Tile, other: Tile): boolean => JSON.stringify(one) === JSON.stringify(other);

/**
 * The tile of a listed photo. The server sends every row of a page again when one of them changes,
 * so the photo keeps the tile it had while that says the same, and only what changed is drawn again.
 *
 * @param last - The tile the photo had before.
 */
export const tileOf = (row: PhotoRow, last?: Tile): Tile => {
  const known = tiles.get(row);

  if (known !== undefined) return known;

  const made: Tile = {
    id: row.id,
    takenAt: row.takenAt,
    tie: row.tie,
    kind: row.kind === "video" ? "video" : "photo",
    width: row.width ?? 0,
    height: row.height ?? 0,
    durationMs: row.durationMs,
    blur: row.blur,
    favorite: row.favorite,
    state: row.state,
    inVault: row.inVault,
    thumb: fileOf(row, "thumb", row.seals.thumb),
    preview: fileOf(row, "preview", row.seals.preview),
  };

  const tile = last !== undefined && isSame(last, made) ? last : made;

  tiles.set(row, tile);

  return tile;
};
