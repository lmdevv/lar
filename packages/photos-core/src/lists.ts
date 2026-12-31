import type { Album, AlbumId } from "./album";
import type { PageOpts, PagedQuery, Paging, Watch } from "./paging";
import { PAGE_ROWS, shelfList, wholeList } from "./photo-list";
import type { PhotoList } from "./photo-list";
import type { PhotoRow } from "./row";
import type { MonthBucket, Order } from "./tile";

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

/** One person's lists, each kept so a screen opened again shows its photos at once. */
export interface PhotoLists {
  readonly of: Readonly<Record<ViewName, PhotoList>>;
  /** An album's list, which is made the first time it is asked for. */
  readonly inAlbum: (albumId: AlbumId) => PhotoList;
}

type Shelf = Exclude<ViewName, "favorites">;

type AlbumItems = PagedQuery<
  { readonly albumId: AlbumId; readonly paginationOpts: PageOpts },
  PhotoRow
>;

/** The queries the lists watch, of `platform.photos`. */
interface ListedPhotos {
  readonly timeline: {
    readonly months: {
      readonly watch: (args: { readonly shelf: Shelf }) => Watch<ReadonlyArray<MonthBucket>>;
    };
    readonly page: PagedQuery<
      { readonly shelf: Shelf; readonly month: string; readonly paginationOpts: PageOpts },
      PhotoRow
    >;
  };
  readonly favorites: {
    readonly list: PagedQuery<{ readonly paginationOpts: PageOpts }, PhotoRow>;
  };
  readonly albums: { readonly items: AlbumItems };
}

/** The list of an album's photos. */
export const albumList = (
  paging: Pick<Paging, "pagedStore">,
  items: AlbumItems,
  albumId: AlbumId,
): PhotoList =>
  wholeList(
    paging,
    (span) => items.watch({ albumId, paginationOpts: { numItems: PAGE_ROWS, ...span } }),
    albumId,
  );

/**
 * The lists of the signed-in person.
 *
 * @param paging - What the client pages with, and words failures with.
 */
export const openLists = (
  { timeline, favorites, albums }: ListedPhotos,
  paging: Paging,
): PhotoLists => {
  const shelfOf = (shelf: Shelf): PhotoList =>
    shelfList(
      paging,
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
      favorites: wholeList(paging, (span) =>
        favorites.list.watch({ paginationOpts: { numItems: PAGE_ROWS, ...span } }),
      ),
    },
    inAlbum: (albumId) => {
      const list = inAlbums.get(albumId) ?? albumList(paging, albums.items, albumId);

      inAlbums.set(albumId, list);

      return list;
    },
  };
};
