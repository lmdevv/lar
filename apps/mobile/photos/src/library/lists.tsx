import { describeFailure } from "@lar-media/mobile-core/failure";
import { pagedStore } from "@lar-media/mobile-core/pages";
import { openLists } from "@lar-media/photos-core/lists";
import type { PhotoLists, ViewName } from "@lar-media/photos-core/lists";
import type { PhotoList, ShownPhotos } from "@lar-media/photos-core/photo-list";
import { usePlatform } from "@lar-media/sdk/react";
import { createContext, use, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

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

/** A list that a screen follows, and what it shows now. */
interface FollowedList {
  readonly list: PhotoList;
  readonly shown: ShownPhotos;
}

/**
 * Follows a screen's list.
 *
 * @throws When used outside `PhotoListsProvider`, a programming error.
 */
export const usePhotoList = (name: ViewName): FollowedList => {
  const lists = use(ListsContext);

  if (lists === null) throw new Error("usePhotoList must be used inside PhotoListsProvider");

  const list = lists.of[name];
  const shown = useSyncExternalStore(list.subscribe, list.getSnapshot);

  return { list, shown };
};
