import type { Href } from "expo-router";

import type { LinkKind } from "@/components/playlists/copy-link";

import { creditArtists } from "@lar-media/music-core/credits";
import type {
  AlbumId,
  ArtistId,
  PlaylistEntry,
  PlaylistId,
  TrackId,
} from "@lar-media/music-core/models";
import type {
  AlbumOps,
  ArtistOps,
  DownloadPress,
  PlaylistOps,
  PlaylistScreen,
  SongOps,
} from "./row-actions";
import type { SheetSong } from "./song-sheet";

/**
 * What the operations behind a sheet's and a menu's actions call: the player, the core, the
 * clipboard, and the router. `useRowSeams` gathers the app's.
 */
export interface RowSeams {
  /** The player's queue change that rejects with its failure, as Song actions sends it. */
  readonly addToQueue: (trackIds: ReadonlyArray<TrackId>, next: boolean) => Promise<void>;
  /** The player's Play next, as Album and Playlist actions send it. */
  readonly playNext: (trackIds: ReadonlyArray<TrackId>) => Promise<void>;
  /** The player's Add to queue, as Album and Playlist actions send it. */
  readonly playLater: (trackIds: ReadonlyArray<TrackId>) => Promise<void>;
  /** Plays `trackIds`, shuffled or in order. */
  readonly playAll: (trackIds: ReadonlyArray<TrackId>, shuffle: boolean) => void;
  /** The core's `music.likes.set`. */
  readonly setLiked: (args: {
    readonly trackId: TrackId;
    readonly liked: boolean;
  }) => Promise<null>;
  /** Copies the link to a record on the music web client. */
  readonly copyLink: (kind: LinkKind, id: string) => Promise<void>;
  readonly openAlbum: (id: AlbumId) => void;
  readonly openArtist: (id: ArtistId) => void;
  /** Opens a page in the tab's stack, such as a playlist's Edit. */
  readonly push: (href: Href) => void;
}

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

/** The operations behind Song actions for `song`, which its sheet and its row's menu share. */
export const songOpsOf = (
  seams: RowSeams,
  song: SheetSong,
  state: {
    /** The playing file's details while `song` plays, else null. */
    readonly audio: string | null;
    readonly downloads: ReadonlyArray<DownloadPress>;
  },
  from: Departure,
): SongOps => ({
  liked: song.liked,
  credits: creditArtists(song),
  audio: state.audio,
  queue: (next) => seams.addToQueue([song.id], next),
  downloads: state.downloads,
  addToPlaylist: () =>
    from.open({ pathname: "/song/[id]/add-to-playlist", params: { id: song.id } }),
  like: async () => {
    await seams.setLiked({ trackId: song.id, liked: !song.liked });
  },
  goToAlbum: () => from.leave(() => seams.openAlbum(song.albumId)),
  goToArtist: (id) => from.leave(() => seams.openArtist(id)),
  copyLink: () => seams.copyLink("track", song.id),
  audioDetails: () => from.open("/audio"),
});

/**
 * The operations behind Album actions for album `albumId`, which its sheet and its row's menu
 * share. `album` is null while the album loads.
 */
export const albumOpsOf = (
  seams: RowSeams,
  albumId: AlbumId,
  state: {
    readonly album: {
      readonly facts: Parameters<typeof creditArtists>[0];
      readonly trackIds: ReadonlyArray<TrackId>;
    } | null;
    /** Whether the person has another device to play on. */
    readonly canPlayOn: boolean;
    readonly downloads: ReadonlyArray<DownloadPress>;
  },
  from: Departure,
): AlbumOps => ({
  credits: state.album === null ? null : creditArtists(state.album.facts),
  trackIds: state.album?.trackIds ?? null,
  canPlayOn: state.canPlayOn,
  downloads: state.downloads,
  queue: (trackIds, next) => (next ? seams.playNext(trackIds) : seams.playLater(trackIds)),
  playOn: () => from.open({ pathname: "/album/[id]/play-on", params: { id: albumId } }),
  goToArtist: (id) => from.leave(() => seams.openArtist(id)),
  copyLink: () => seams.copyLink("album", albumId),
});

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
export const playlistOpsOf = (
  seams: RowSeams,
  playlistId: PlaylistId,
  downloads: ReadonlyArray<DownloadPress>,
  from: Departure,
): PlaylistOps => ({
  queue: (trackIds, next) => (next ? seams.playNext(trackIds) : seams.playLater(trackIds)),
  downloads,
  open: (screen) => {
    const { over, pathname } = PLAYLIST_SCREENS[screen];
    const href: Href = { pathname, params: { id: playlistId } };

    if (over === "sheet") from.open(href);
    else from.leave(() => seams.push(href));
  },
  copyLink: () => seams.copyLink("playlist", playlistId),
});

/**
 * The operations behind the artist page's More menu on the artist's top songs, `trackIds` (null
 * while they load), which an artist row's menu and its VoiceOver actions share.
 */
export const artistOpsOf = (
  seams: Pick<RowSeams, "playNext" | "playAll">,
  trackIds: ReadonlyArray<TrackId> | null,
): ArtistOps => ({
  trackIds,
  playNext: (ids) => seams.playNext(ids),
  shuffle: (ids) => seams.playAll(ids, true),
});
