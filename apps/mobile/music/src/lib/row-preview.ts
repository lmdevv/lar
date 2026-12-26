import { creditText } from "@lar-media/music-core/credits";
import type { AlbumLine, ArtistLine } from "./handoff";
import type { Playlist } from "@lar-media/music-core/models";
import { playlistLine } from "@lar-media/music-core/playlist-format";

/** A touch-and-hold target that opens a page and draws a compact preview card. */
export type PreviewTarget =
  | { readonly kind: "album"; readonly album: AlbumLine }
  | { readonly kind: "artist"; readonly artist: ArtistLine }
  | {
      readonly kind: "playlist";
      readonly playlist: Playlist;
      /** Whether it is shared with the viewer by name, as the Shared shelf's rows are. */
      readonly sharedByName: boolean;
    };

/** What a compact touch-and-hold preview card draws for an album, artist, or playlist. */
export interface RowPreview {
  readonly title: string;
  readonly subtitle: string;
  readonly artUrl: string | null;
  readonly recyclingKey: string;
  /** Artists use a circle crop matching artist tiles; albums and playlists use rounded squares. */
  readonly crop: "square" | "circle";
}

/** Builds the compact preview card fields for `target` from what its row already holds. */
export const previewCardOf = (target: PreviewTarget): RowPreview => {
  if (target.kind === "album") {
    const { album } = target;
    const artists = creditText(album);

    return {
      title: album.title,
      subtitle: album.year === null ? artists : `${artists} · ${String(album.year)}`,
      artUrl: album.artUrl,
      recyclingKey: album.id,
      crop: "square",
    };
  }

  if (target.kind === "artist") {
    const { artist } = target;

    return {
      title: artist.name,
      subtitle: "Artist",
      artUrl: artist.artUrl,
      recyclingKey: artist.id,
      crop: "circle",
    };
  }

  const { playlist } = target;

  return {
    title: playlist.name,
    subtitle: playlistLine(playlist),
    artUrl: playlist.artUrls[0] ?? null,
    recyclingKey: playlist.id,
    crop: "square",
  };
};
