import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { isFailure } from "@lar-media/ui/lib/failure";
import { useState } from "react";

import { PhotoId } from "@/library/photo-id";
import { tileOf } from "@/library/row";
import type { Tile } from "@/timeline/tile";

import type { PhotoDetail } from "./details";

/** A photo as the viewer has it: its tile, and what more the server tells of it. */
interface Shown {
  /** Its tile; the last one it had once it is gone, and null until there is one. */
  readonly tile: Tile | null;
  readonly detail: PhotoDetail | null;
  /** Whether there is no such photo, or none this person may see. */
  readonly gone: boolean;
}

/** Follows one photo, by its place in the screen's list at first and by itself from then on. */
export const useShown = (listed: Tile | null, photo: string): Shown => {
  const { photos } = usePlatform();
  const read = usePlatformQuery(photos.assets.get, { photoId: PhotoId.make(photo) });
  // It asks in no album's name, so a photo that only an album lends is not found.
  const detail = read.status === "success" && read.data.seenIn === "place" ? read.data : null;
  const now = detail === null ? listed : tileOf(detail);
  const [last, setLast] = useState(now);

  if (now !== null && now !== last) setLast(now);

  return {
    tile: now ?? (last?.id === photo ? last : null),
    detail,
    gone: read.status === "error" && isFailure(read.error, "NotFound"),
  };
};
