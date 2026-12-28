import { versionInAddress } from "@lar-media/contracts/photo-seal";
import type { PlatformSdk } from "@lar-media/sdk/promise";

import type { PictureFile, Tile } from "@/timeline/tile";

import type { AlbumId } from "./album";

/**
 * A photo as every list of the server has it. One of the trash also says when it goes. That only an
 * album shows it is said by the album's list as `lent`, and by the photo's details as `seenIn`.
 */
export type PhotoRow = Awaited<
  ReturnType<PlatformSdk["photos"]["favorites"]["list"]>
>["page"][number] & {
  readonly goesAt?: number | null;
  readonly lent?: boolean;
  readonly seenIn?: "album" | "place";
};

/** A photo's files that a list carries, and all of them for one read alone. */
type Rendition = "thumb" | "preview" | "play" | "original";

/**
 * One file of a photo as a page asks for it; null while the server offers none.
 *
 * @param album - The album the photo was read from. Its address names the album unless the photo is
 *   in the person's own vault, since the album may be all that shows it to them.
 */
export const fileOf = (
  { id, version, inVault }: { readonly id: string } & Pick<PhotoRow, "version" | "inVault">,
  rendition: Rendition,
  seal: string | null,
  album: AlbumId | null,
): PictureFile | null => {
  if (seal === null) return null;

  const file = { photoId: id, version: versionInAddress(version), rendition, seal };

  return album === null || inVault ? file : { ...file, albumId: album };
};

const tiles = new WeakMap<PhotoRow, Tile>();

/** Whether two tiles of {@link tileOf} say the same, whose fields are in one order. */
const isSame = (one: Tile, other: Tile): boolean => JSON.stringify(one) === JSON.stringify(other);

/**
 * The tile of a listed photo. The server sends every row of a page again when one of them changes,
 * so the photo keeps the tile it had while that says the same, and only what changed is drawn again.
 *
 * @param album - The album the photo was read from; null for any other list.
 * @param last - The tile the photo had before.
 */
export const tileOf = (row: PhotoRow, album: AlbumId | null, last?: Tile): Tile => {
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
    live: row.live,
    blur: row.blur,
    favorite: row.favorite,
    state: row.state,
    inVault: row.inVault,
    lent: row.lent ?? row.seenIn === "album",
    goesAt: row.goesAt ?? null,
    thumb: fileOf(row, "thumb", row.seals.thumb, album),
    preview: fileOf(row, "preview", row.seals.preview, album),
  };

  const tile = last !== undefined && isSame(last, made) ? last : made;

  tiles.set(row, tile);

  return tile;
};
