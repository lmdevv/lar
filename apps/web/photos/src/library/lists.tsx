import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import type { PageOpts, PagedQuery } from "@lar-media/ui/lib/pages";
import { createContext, use, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import type { Order } from "@/timeline/tile";

import type { Album, AlbumId } from "./album";
import { PAGE_ROWS, shelfList, wholeList } from "./photo-list";
import type { PhotoList, ShownPhotos } from "./photo-list";
import type { PhotoRow } from "./row";

/** The screens of a person's own photos, each with an address of its own. */
export type ViewName = "timeline" | "favorites" | "archive" | "trash";

/** Where a person looks at photos: one of the screens, or an album as they see it now. */
export type PhotosView =
  | { readonly name: ViewName; readonly album: null }
  | { readonly name: "album"; readonly album: Album };

/** The view of a screen. */
export const screenView = (name: ViewName): PhotosView => ({ name, album: null });

/** The order a view has its photos in. */
export const orderOf = ({ album }: PhotosView): Order => (album === null ? "newest" : "oldest");

interface PhotoLists {
  readonly of: Readonly<Record<ViewName, PhotoList>>;
  /** An album's list, which is made the first time it is asked for. */
  readonly inAlbum: (albumId: AlbumId) => PhotoList;
}

/** What an album's first page is asked with. */
const firstOf = (albumId: AlbumId) => ({
  albumId,
  paginationOpts: { numItems: PAGE_ROWS, cursor: null },
});

/** What a screen's first page of favorites is asked with. */
const FIRST_FAVORITES = { paginationOpts: { numItems: PAGE_ROWS, cursor: null } };

/** The list of an album's photos. */
export const albumList = (
  items: PagedQuery<{ readonly albumId: AlbumId; readonly paginationOpts: PageOpts }, PhotoRow>,
  albumId: AlbumId,
): PhotoList =>
  wholeList(
    (span) => items.watch({ albumId, paginationOpts: { numItems: PAGE_ROWS, ...span } }),
    albumId,
  );

const openLists = ({ timeline, favorites, albums }: PlatformSdk["photos"]): PhotoLists => {
  const shelfOf = (shelf: Exclude<ViewName, "favorites">): PhotoList =>
    shelfList(
      timeline.months.watch({ shelf }),
      (month) => (span) =>
        timeline.page.watch({ shelf, month, paginationOpts: { numItems: PAGE_ROWS, ...span } }),
    );

  const inAlbums = new Map<AlbumId, PhotoList>();

  return {
    of: {
      timeline: shelfOf("timeline"),
      archive: shelfOf("archive"),
      trash: shelfOf("trash"),
      favorites: wholeList((span) =>
        favorites.list.watch({ paginationOpts: { numItems: PAGE_ROWS, ...span } }),
      ),
    },
    inAlbum: (albumId) => {
      const list = inAlbums.get(albumId) ?? albumList(albums.items, albumId);

      inAlbums.set(albumId, list);

      return list;
    },
  };
};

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
  const [lists] = useState(() => openLists(photos));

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
