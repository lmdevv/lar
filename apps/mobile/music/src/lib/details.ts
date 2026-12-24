import { useAllPages, useFirstRows } from "@lar-media/mobile-core/pages";
import type { Personal } from "@lar-media/player/home-shelves";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import type { PagedQuery, PageOpts, Paged } from "@lar-media/mobile-core/pages";
import { useMemo } from "react";

import type {
  AlbumDetail,
  AlbumId,
  ArtistDetail,
  ArtistId,
  HistoryEntry,
  PlaylistDetail,
  PlaylistId,
} from "@lar-media/music-core/models";
import { rowsRead } from "./detail-state";
import { useMusic, useQueryState, useReadSettled } from "./platform";

type Music = PlatformSdk["music"];

const PAGE_ROWS = 100;

const joined = <A, Row, B>(
  record: A | Error | undefined,
  rows: ReadonlyArray<Row> | Error | undefined,
  join: (record: A, rows: ReadonlyArray<Row>) => B,
): B | Error | undefined => {
  if (record instanceof Error) return record;

  if (rows instanceof Error) return rows;

  return record === undefined || rows === undefined ? undefined : join(record, rows);
};

const useRows = <Args, Row>(
  query: PagedQuery<Args, Row>,
  argsAt: ((paginationOpts: PageOpts) => Args) | "skip",
): ReadonlyArray<Row> | Error | undefined => rowsRead(useAllPages(query, argsAt, PAGE_ROWS));

/** The arguments the album page reads its songs with, by page. */
const albumTracksAt = (albumId: AlbumId) => (paginationOpts: PageOpts) => ({
  albumId,
  paginationOpts,
});

/** The arguments the artist page reads their albums with, by page. */
const artistAlbumsAt = (artistId: ArtistId) => (paginationOpts: PageOpts) => ({
  artistId,
  paginationOpts,
});

/** The arguments the playlist page reads its entries with, by page. */
const playlistItemsAt = (playlistId: PlaylistId) => (paginationOpts: PageOpts) => ({
  playlistId,
  paginationOpts,
});

/** The first page's options, as `useAllPages` asks for it. */
const FIRST_PAGE: PageOpts = { numItems: PAGE_ROWS, cursor: null };

/**
 * An album and every one of its songs; an `Error` for a failure, undefined while it loads. Pass
 * `"skip"` to wait.
 */
export const useAlbumDetail = (albumId: AlbumId | "skip"): AlbumDetail | Error | undefined => {
  const music = useMusic();
  const facts = useReadSettled(music.albums.get, albumId === "skip" ? "skip" : { albumId });
  const tracks = useRows(music.albums.tracks, albumId === "skip" ? "skip" : albumTracksAt(albumId));

  return useMemo(
    () => joined(facts, tracks, (album, rows) => ({ ...album, tracks: rows })),
    [facts, tracks],
  );
};

/** An artist with every album and their top songs. */
export const useArtistDetail = (artistId: ArtistId): ArtistDetail | Error | undefined => {
  const music = useMusic();
  const artist = useReadSettled(music.artists.get, { artistId });
  const albums = useRows(music.artists.albums, artistAlbumsAt(artistId));

  return useMemo(
    () =>
      joined(artist, albums, (found, rows) => ({
        artist: found.artist,
        topTracks: found.topTracks,
        albums: rows,
      })),
    [artist, albums],
  );
};

/** A playlist with every entry. */
export const usePlaylistDetail = (playlistId: PlaylistId): PlaylistDetail | Error | undefined => {
  const music = useMusic();
  const playlist = useReadSettled(music.playlists.get, { playlistId });
  const items = useRows(music.playlists.items, playlistItemsAt(playlistId));

  return useMemo(
    () => joined(playlist, items, (found, rows) => ({ playlist: found, items: rows })),
    [playlist, items],
  );
};

/**
 * Starts the queries the album page reads first, with the same arguments, so the page joins them:
 * the album and its first page of songs. A later page waits for the page.
 */
export const preloadAlbum = (music: Music, albumId: AlbumId): void => {
  void music.albums.get.preload({ albumId });
  void music.albums.tracks.preload(albumTracksAt(albumId)(FIRST_PAGE));
};

/** Starts the queries the artist page reads first: the artist and their first page of albums. */
export const preloadArtist = (music: Music, artistId: ArtistId): void => {
  void music.artists.get.preload({ artistId });
  void music.artists.albums.preload(artistAlbumsAt(artistId)(FIRST_PAGE));
};

/** Starts the queries the playlist page reads first: the playlist and its first page of entries. */
export const preloadPlaylist = (music: Music, playlistId: PlaylistId): void => {
  void music.playlists.get.preload({ playlistId });
  void music.playlists.items.preload(playlistItemsAt(playlistId)(FIRST_PAGE));
};

/**
 * The arguments every screen reads `music.library.home` with, so they share one subscription with
 * the copy held from launch (`HeldHome`).
 */
export const LIBRARY_HOME = {};

/**
 * The arguments every screen reads `music.library.personal` with, so they share one subscription
 * with the copy held from launch (`HeldHome`).
 */
export const LIBRARY_PERSONAL = {};

/**
 * The shelves built from what you play, or undefined while they load. A failure reads as
 * undefined too and never throws: Home then shows only what `music.library.home` gives it.
 */
export const usePersonal = (): Personal | undefined => {
  const state = useQueryState(useMusic().library.personal, LIBRARY_PERSONAL);

  return state.status === "success" ? state.data : undefined;
};

/** How many plays Home and Search read for their recently played songs. */
export const RECENT_PLAYS = 50;

/**
 * Your latest plays' pages, up to `count` rows, `count` to a page. A failure stays in the state
 * and never throws, so the copy held from launch can read it above every error boundary.
 */
export const useHistoryPages = (count: number): Paged<HistoryEntry> =>
  useFirstRows(useMusic().history.list, (paginationOpts) => ({ paginationOpts }), count, count);

/**
 * Your latest plays, newest first, up to `count`; undefined while they load. A failed page throws
 * to the route's error screen.
 */
export const useHistory = (count: number): ReadonlyArray<HistoryEntry> | undefined => {
  const paged = useHistoryPages(count);

  if (paged.status === "failed") throw new Error(paged.message);

  if (paged.status !== "ready") return undefined;

  if (paged.rows.length < count && paged.next.kind !== "done") {
    if (paged.next.kind === "failed") throw new Error(paged.next.message);

    return undefined;
  }

  return paged.rows.slice(0, count);
};

/**
 * Reads a paginated music query once, page after page, until it ends or holds `max` rows. Each
 * request needs the previous page's cursor, so pages load one after another.
 */
export const readPages = async <Row>(
  read: (paginationOpts: PageOpts) => Promise<{
    readonly page: ReadonlyArray<Row>;
    readonly isDone: boolean;
    readonly continueCursor: string;
  }>,
  max: number,
): Promise<ReadonlyArray<Row>> => {
  const collect = async (
    cursor: string | null,
    loaded: ReadonlyArray<Row>,
  ): Promise<ReadonlyArray<Row>> => {
    const page = await read({ numItems: PAGE_ROWS, cursor });

    if (!page.isDone && page.continueCursor === cursor) {
      throw new Error("The list stopped advancing; load it again");
    }

    const rows = [...loaded, ...page.page];

    return page.isDone || rows.length >= max
      ? rows.slice(0, max)
      : collect(page.continueCursor, rows);
  };

  return collect(null, []);
};

/**
 * The first rows of a paginated music query, up to `count`, and whether they are all of them;
 * undefined while they load. A failed page throws to the route's error screen.
 */
export const useFirstOf = <Args, Row>(
  query: PagedQuery<Args, Row>,
  argsAt: (paginationOpts: PageOpts) => Args,
  count: number,
): { readonly rows: ReadonlyArray<Row>; readonly done: boolean } | undefined => {
  const paged = useFirstRows(query, argsAt, count, count);

  if (paged.status === "failed") throw new Error(paged.message);

  if (paged.status !== "ready") return undefined;

  if (paged.next.kind === "failed") throw new Error(paged.next.message);

  if (paged.rows.length < count && paged.next.kind !== "done") return undefined;

  return {
    rows: paged.rows.slice(0, count),
    done: paged.next.kind === "done" && paged.rows.length <= count,
  };
};
