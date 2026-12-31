import type { Album } from "@lar-media/photos-core/album";
import { photoIn } from "@lar-media/photos-core/details";
import type { PhotoDetail } from "@lar-media/photos-core/details";
import { tileOf } from "@lar-media/photos-core/row";
import type { Tile } from "@lar-media/photos-core/tile";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { isFailure } from "@lar-media/ui/lib/failure";
import { useState } from "react";

/** A photo as the viewer has it: its tile, and what more the server tells of it. */
interface Shown {
  /** Its tile; the last one it had once it is gone, and null until there is one. */
  readonly tile: Tile | null;
  readonly detail: PhotoDetail | null;
  /**
   * What it is gone from: from everywhere, as far as this person may see, or from the album it is
   * open in, though they see it in its own place. Null while it is there.
   */
  readonly gone: "everywhere" | "album" | null;
}

/** Follows one photo, by its place in the view's list at first and by itself from then on. */
export const useShown = (listed: Tile | null, photo: string, album: Album | null): Shown => {
  const { photos } = usePlatform();
  const read = usePlatformQuery(photos.assets.get, photoIn(photo, album));
  const found = read.status === "success" ? read.data : null;
  const isOut = album !== null && found?.seenIn === "place" && !found.inAlbum;
  const detail = isOut ? null : found;
  const now = detail === null ? listed : tileOf(detail, album?.id ?? null);
  const [last, setLast] = useState(now);

  if (now !== null && now !== last) setLast(now);

  return {
    tile: now ?? (last?.id === photo ? last : null),
    detail,
    gone: isOut
      ? "album"
      : read.status === "error" && isFailure(read.error, "NotFound")
        ? "everywhere"
        : null,
  };
};
