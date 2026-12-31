import type { AlbumId } from "@lar-media/photos-core/album";
import { openLists } from "@lar-media/photos-core/lists";
import type { PhotoLists, PhotosView, ViewName } from "@lar-media/photos-core/lists";
import { PAGE_ROWS } from "@lar-media/photos-core/photo-list";
import type { PhotoList, ShownPhotos } from "@lar-media/photos-core/photo-list";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { pagedStore } from "@lar-media/ui/lib/pages";
import { createContext, use, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

/** What an album's first page is asked with. */
const firstOf = (albumId: AlbumId) => ({
  albumId,
  paginationOpts: { numItems: PAGE_ROWS, cursor: null },
});

/** What a screen's first page of favorites is asked with. */
const FIRST_FAVORITES = { paginationOpts: { numItems: PAGE_ROWS, cursor: null } };

/** Loads what lays out a screen: how many photos each month has. Settles on the first answer. */
export const preloadView = ({ photos }: PlatformSdk, view: ViewName): Promise<void> =>
  view === "favorites"
    ? photos.favorites.list.preload(FIRST_FAVORITES)
    : photos.timeline.months.preload({ shelf: view });

/** Loads what lays out an album: whose it is, and its first photos. Settles on the first answers. */
export const preloadAlbum = async ({ photos }: PlatformSdk, albumId: AlbumId): Promise<void> => {
  await Promise.all([
    photos.albums.get.preload({ albumId }),
    photos.albums.items.preload(firstOf(albumId)),
  ]);
};

const ListsContext = createContext<PhotoLists | null>(null);

/**
 * Keeps one person's lists for the screens under it, so a screen opened again shows its photos at
 * once. Key it by the session: another person's photos then start anew.
 */
export function PhotoListsProvider({ children }: { readonly children: ReactNode }) {
  const { photos } = usePlatform();
  const [lists] = useState(() => openLists(photos, { pagedStore, describeFailure }));

  return <ListsContext value={lists}>{children}</ListsContext>;
}

/** A list that a view follows, and what it shows now. */
interface FollowedList {
  readonly list: PhotoList;
  readonly shown: ShownPhotos;
}

/** Follows a view's list. */
export const usePhotoList = (view: PhotosView): FollowedList => {
  const lists = use(ListsContext);

  if (lists === null) throw new Error("usePhotoList must be used inside PhotoListsProvider");

  const list = view.album === null ? lists.of[view.name] : lists.inAlbum(view.album.id);
  const shown = useSyncExternalStore(list.subscribe, list.getSnapshot);

  return { list, shown };
};
