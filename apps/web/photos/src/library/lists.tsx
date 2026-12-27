import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { createContext, use, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { PAGE_ROWS, shelfList, wholeList } from "./photo-list";
import type { PhotoList, ShownPhotos } from "./photo-list";

/** The screens of photos, each with an address of its own. */
export type ViewName = "timeline" | "favorites" | "archive" | "trash";

type PhotoLists = Readonly<Record<ViewName, PhotoList>>;

/** What a screen's first page of favorites is asked with. */
const FIRST_FAVORITES = { paginationOpts: { numItems: PAGE_ROWS, cursor: null } };

const openLists = ({ timeline, favorites }: PlatformSdk["photos"]): PhotoLists => {
  const shelfOf = (shelf: Exclude<ViewName, "favorites">): PhotoList =>
    shelfList(
      timeline.months.watch({ shelf }),
      (month) => (span) =>
        timeline.page.watch({ shelf, month, paginationOpts: { numItems: PAGE_ROWS, ...span } }),
    );

  return {
    timeline: shelfOf("timeline"),
    archive: shelfOf("archive"),
    trash: shelfOf("trash"),
    favorites: wholeList((span) =>
      favorites.list.watch({ paginationOpts: { numItems: PAGE_ROWS, ...span } }),
    ),
  };
};

/** Loads what lays out a screen: how many photos each month has. Settles on the first answer. */
export const preloadView = ({ photos }: PlatformSdk, view: ViewName): Promise<void> =>
  view === "favorites"
    ? photos.favorites.list.preload(FIRST_FAVORITES)
    : photos.timeline.months.preload({ shelf: view });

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

/** A list that a screen follows, and what it shows now. */
interface FollowedList {
  readonly list: PhotoList;
  readonly shown: ShownPhotos;
}

/** Follows a screen's list. */
export const usePhotoList = (view: ViewName): FollowedList => {
  const lists = use(ListsContext);

  if (lists === null) throw new Error("usePhotoList must be used inside PhotoListsProvider");

  const list = lists[view];
  const shown = useSyncExternalStore(list.subscribe, list.getSnapshot);

  return { list, shown };
};
