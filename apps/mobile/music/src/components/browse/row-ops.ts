import { router } from "expo-router";
import type { Href } from "expo-router";

import { useDownloadPresses } from "@/components/downloads/download-row";
import { useCopyLink } from "@/components/playlists/copy-link";
import { creditArtists } from "@/lib/credits";
import type { AlbumId, PlaylistEntry, PlaylistId, TrackId } from "@/lib/models";
import { fileDetails } from "@/lib/playback-format";
import { useMusic } from "@/lib/platform";
import type { AlbumOps, ArtistOps, PlaylistOps, PlaylistScreen, SongOps } from "@/lib/row-actions";
import type { SheetSong } from "@/lib/song-sheet";
import { useDevices, useNowPlaying, usePlayerActions, usePlayerCommands } from "@/player";

import { openAlbum, openArtist } from "./open-page";

/**
 * How an action leaves the place it was chosen in. A sheet replaces itself with the next sheet and
 * closes before it opens a page; a row's menu has already closed, so it only opens.
 */
export interface Departure {
  /** Opens a sheet, or a page over the tabs, such as Add to playlist or Edit. */
  readonly open: (href: Href) => void;
  /** Runs `open`, which opens a page in the tab's stack. */
  readonly leave: (open: () => void) => void;
}

/** The departure of a row's menu. */
export const FROM_MENU: Departure = {
  open: (href) => router.push(href),
  leave: (open) => open(),
};

/** The operations behind Song actions for `song`, which its sheet and its row's menu share. */
export const useSongOps = (song: SheetSong, from: Departure): SongOps => {
  const music = useMusic();
  const { addToQueue } = usePlayerCommands();
  const copy = useCopyLink();
  const { nowPlaying } = useNowPlaying();
  const downloads = useDownloadPresses({ kind: "track", id: song.id });
  const playing = nowPlaying?.trackId === song.id ? nowPlaying : null;

  return {
    liked: song.liked,
    credits: creditArtists(song),
    audio: playing === null ? null : fileDetails(playing),
    queue: (next) => addToQueue([song.id], next),
    downloads,
    addToPlaylist: () =>
      from.open({ pathname: "/song/[id]/add-to-playlist", params: { id: song.id } }),
    like: async () => {
      await music.likes.set({ trackId: song.id, liked: !song.liked });
    },
    goToAlbum: () => from.leave(() => openAlbum({ id: song.albumId })),
    goToArtist: (id) => from.leave(() => openArtist({ id })),
    copyLink: () => copy("track", song.id),
    audioDetails: () => from.open("/audio"),
  };
};

/**
 * The operations behind Album actions for album `albumId`, which its sheet and its row's menu
 * share. `album` is null while the album loads.
 */
export const useAlbumOps = (
  albumId: AlbumId,
  album: {
    readonly facts: Parameters<typeof creditArtists>[0];
    readonly trackIds: ReadonlyArray<TrackId>;
  } | null,
  from: Departure,
): AlbumOps => {
  const { playNext, playLater } = usePlayerActions();
  const { devices } = useDevices();
  const copy = useCopyLink();
  const downloads = useDownloadPresses({ kind: "album", id: albumId });

  return {
    credits: album === null ? null : creditArtists(album.facts),
    trackIds: album?.trackIds ?? null,
    canPlayOn: devices.length > 0,
    downloads,
    queue: (trackIds, next) => (next ? playNext(trackIds) : playLater(trackIds)),
    playOn: () => from.open({ pathname: "/album/[id]/play-on", params: { id: albumId } }),
    goToArtist: (id) => from.leave(() => openArtist({ id })),
    copyLink: () => copy("album", albumId),
  };
};

/** The songs of a playlist's entries that play: those in a library the viewer can open. */
export const playableTrackIds = (items: ReadonlyArray<PlaylistEntry>): ReadonlyArray<TrackId> =>
  items.flatMap((entry) => (entry.available && entry.track !== null ? [entry.track.id] : []));

const PLAYLIST_SCREENS = {
  edit: { over: "page", pathname: "/playlist/[id]/edit" },
  sharing: { over: "page", pathname: "/playlist/[id]/share" },
  delete: { over: "sheet", pathname: "/playlist/[id]/delete" },
  leave: { over: "sheet", pathname: "/playlist/[id]/leave" },
} as const satisfies Record<
  PlaylistScreen,
  { readonly over: "page" | "sheet"; readonly pathname: string }
>;

/** The operations behind Playlist actions for `playlistId`, which its sheet and its row's menu share. */
export const usePlaylistOps = (playlistId: PlaylistId, from: Departure): PlaylistOps => {
  const { playNext, playLater } = usePlayerActions();
  const copy = useCopyLink();
  const downloads = useDownloadPresses({ kind: "playlist", id: playlistId });

  return {
    queue: (trackIds, next) => (next ? playNext(trackIds) : playLater(trackIds)),
    downloads,
    open: (screen) => {
      const { over, pathname } = PLAYLIST_SCREENS[screen];
      const href: Href = { pathname, params: { id: playlistId } };

      if (over === "sheet") from.open(href);
      else from.leave(() => router.push(href));
    },
    copyLink: () => copy("playlist", playlistId),
  };
};

/** The player calls the artist page's More menu makes. */
interface ArtistPlayer {
  readonly playNext: (trackIds: ReadonlyArray<TrackId>) => Promise<void>;
  readonly playAll: (trackIds: ReadonlyArray<TrackId>, shuffle: boolean) => void;
}

/**
 * The operations behind the artist page's More menu on the artist's top songs, `trackIds` (null
 * while they load), which an artist row's menu shares.
 */
export const artistOpsOf = (
  { playNext, playAll }: ArtistPlayer,
  trackIds: ReadonlyArray<TrackId> | null,
): ArtistOps => ({
  trackIds,
  playNext: (ids) => playNext(ids),
  shuffle: (ids) => playAll(ids, true),
});
