import type { AlbumCard } from "./models";

/** One of the shortcut tiles at the top of the desktop Home: an album or a playlist. */
export type QuickTile<Playlist> =
  | { readonly kind: "album"; readonly album: AlbumCard }
  | { readonly kind: "playlist"; readonly playlist: Playlist };

/** How many tiles the desktop Home shows. */
export const QUICK_TILES = 6;

/**
 * The desktop Home's shortcut tiles: the albums back in rotation, then the person's playlists, then
 * the albums added last, each once, the first `QUICK_TILES` of them. The added albums fill the
 * tiles of a person who has played nothing yet and has no playlists.
 */
export const quickTiles = <Playlist extends { readonly id: string }>(
  rotation: ReadonlyArray<AlbumCard>,
  playlists: ReadonlyArray<Playlist>,
  added: ReadonlyArray<AlbumCard>,
): ReadonlyArray<QuickTile<Playlist>> => {
  const all: ReadonlyArray<QuickTile<Playlist>> = [
    ...rotation.map((album) => ({ kind: "album" as const, album })),
    ...playlists.map((playlist) => ({ kind: "playlist" as const, playlist })),
    ...added.map((album) => ({ kind: "album" as const, album })),
  ];

  const seen = new Set<string>();

  return all
    .filter((tile) => {
      const id = tile.kind === "album" ? tile.album.id : tile.playlist.id;

      if (seen.has(id)) return false;

      seen.add(id);

      return true;
    })
    .slice(0, QUICK_TILES);
};
