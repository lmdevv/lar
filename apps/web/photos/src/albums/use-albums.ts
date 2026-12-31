import type { Album } from "@lar-media/photos-core/album";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { preloadFirstPage, useAllPages } from "@lar-media/ui/lib/pages";
import type { PageOpts, Paged } from "@lar-media/ui/lib/pages";
import { useMemo } from "react";

/** The most albums the server puts on a page. */
const ROWS = 50;

const albumsAt = (paginationOpts: PageOpts) => ({ paginationOpts });

/** Loads the first page that {@link useAlbums} opens. */
export const preloadAlbums = ({ photos }: PlatformSdk): Promise<void> =>
  preloadFirstPage(photos.albums.list, albumsAt, ROWS);

/** The albums, the one that changed last first. */
export const lastChangedFirst = (albums: ReadonlyArray<Album>): ReadonlyArray<Album> =>
  albums.toSorted((one, other) => other.updatedAt - one.updatedAt);

/**
 * Follows every album the person sees, their own and those shared with them, the one that changed
 * last first. The server lists them by id, so where one belongs is known once all of them are here.
 */
export const useAlbums = (): Paged<Album> => {
  const { photos } = usePlatform();
  const albums = useAllPages(photos.albums.list, albumsAt, ROWS);

  return useMemo(
    () => (albums.status === "ready" ? { ...albums, rows: lastChangedFirst(albums.rows) } : albums),
    [albums],
  );
};
