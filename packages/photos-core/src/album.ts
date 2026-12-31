import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Schema } from "effect";

import { countText } from "./count-text";

/** An album's id as the server's commands take it. The server checks that there is such an album. */
export const AlbumId = Schema.String.pipe(Schema.brand("Id<photoAlbums>"));

export type AlbumId = typeof AlbumId.Type;

/** An album as the signed-in person sees it. */
export type Album = Awaited<ReturnType<PlatformSdk["photos"]["albums"]["get"]>>;

/** Whether the person may add photos to an album and take them out. */
export const mayFill = ({ access }: Pick<Album, "access">): boolean => access !== "viewer";

/** Whether anyone but its owner sees an album. */
export const isShared = ({
  access,
  visibility,
  sharedWithPeople,
}: Pick<Album, "access" | "visibility" | "sharedWithPeople">): boolean =>
  access !== "owner" || visibility === "shared" || sharedWithPeople;

/**
 * What is said of an album in a line, such as `4 photos · Ada · Everyone`: how many photos it holds,
 * whose it is when it is someone else's, and whether everyone sees it.
 *
 * @param shown - How many of its photos the person sees, once that is known. Until then it is what
 *   the album holds, which a person who may only look is not told, since they may not see them all.
 */
export const factsOf = (
  { access, owner, visibility, count }: Pick<Album, "access" | "owner" | "visibility" | "count">,
  shown: number | null = null,
): string => {
  const seen = shown ?? count;

  return [
    seen === null ? null : countText(seen),
    access === "owner" ? null : (owner?.name ?? null),
    visibility === "shared" ? "Everyone" : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
};
