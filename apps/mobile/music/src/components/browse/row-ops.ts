import { router } from "expo-router";

import { useDownloadPresses } from "@/components/downloads/download-row";
import { useCopyLink } from "@/components/playlists/copy-link";
import type { AlbumId, PlaylistId } from "@lar-media/music-core/models";
import { fileDetails } from "@lar-media/music-core/playback-format";
import { useMusic } from "@/lib/platform";
import type { AlbumOps, PlaylistOps, SongOps } from "@/lib/row-actions";
import { albumOpsOf, playlistOpsOf, songOpsOf } from "@/lib/row-ops";
import type { Departure, RowSeams } from "@/lib/row-ops";
import type { SheetSong } from "@/lib/song-sheet";
import { useDevices, useNowPlaying, usePlayerActions, usePlayerCommands } from "@/player";

import { openAlbum, openArtist } from "./open-page";
import { usePlayList } from "./play";

/** The departure of a row's menu. */
export const FROM_MENU: Departure = {
  open: (href) => router.push(href),
  leave: (open) => open(),
};

/** The app's player, core, clipboard, and router, as the operations behind actions call them. */
export const useRowSeams = (): RowSeams => {
  const music = useMusic();
  const { addToQueue } = usePlayerCommands();
  const { playNext, playLater } = usePlayerActions();
  const { playAll } = usePlayList();
  const copyLink = useCopyLink();

  return {
    addToQueue,
    playNext,
    playLater,
    playAll,
    setLiked: (args) => music.likes.set(args),
    copyLink,
    openAlbum: (id) => openAlbum({ id }),
    openArtist: (id) => openArtist({ id }),
    push: (href) => router.push(href),
  };
};

/** The operations behind Song actions for `song`, which its sheet and its row's menu share. */
export const useSongOps = (song: SheetSong, from: Departure): SongOps => {
  const seams = useRowSeams();
  const { nowPlaying } = useNowPlaying();
  const downloads = useDownloadPresses({ kind: "track", id: song.id });
  const playing = nowPlaying?.trackId === song.id ? nowPlaying : null;

  return songOpsOf(
    seams,
    song,
    { audio: playing === null ? null : fileDetails(playing), downloads },
    from,
  );
};

/**
 * The operations behind Album actions for album `albumId`, which its sheet and its row's menu
 * share. `album` is null while the album loads.
 */
export const useAlbumOps = (
  albumId: AlbumId,
  album: Parameters<typeof albumOpsOf>[2]["album"],
  from: Departure,
): AlbumOps => {
  const seams = useRowSeams();
  const { devices } = useDevices();
  const downloads = useDownloadPresses({ kind: "album", id: albumId });

  return albumOpsOf(seams, albumId, { album, canPlayOn: devices.length > 0, downloads }, from);
};

/** The operations behind Playlist actions for `playlistId`, which its sheet and its row's menu share. */
export const usePlaylistOps = (playlistId: PlaylistId, from: Departure): PlaylistOps => {
  const seams = useRowSeams();
  const downloads = useDownloadPresses({ kind: "playlist", id: playlistId });

  return playlistOpsOf(seams, playlistId, downloads, from);
};
