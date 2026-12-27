import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Schema } from "effect";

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
