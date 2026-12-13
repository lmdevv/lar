import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { asAlbumId, asArtistId } from "./models";
import type { AlbumCard } from "./models";
import { QUICK_TILES, quickTiles } from "./quick-tiles";
import type { QuickTile } from "./quick-tiles";

interface Playlist {
  readonly id: string;
  readonly name: string;
}

const albumOf = (id: string): AlbumCard => ({
  id: asAlbumId(id),
  title: `Album ${id}`,
  artist: "Massive Attack",
  artistId: asArtistId("massive-attack"),
  year: 1998,
  artUrl: null,
  trackCount: 11,
});

const playlistOf = (id: string): Playlist => ({ id, name: `Playlist ${id}` });

const idsOf = (tiles: ReadonlyArray<QuickTile<Playlist>>) =>
  tiles.map((tile) => (tile.kind === "album" ? tile.album.id : tile.playlist.id));

describe("quickTiles", () => {
  it("puts the albums back in rotation first, then playlists, then albums added last", () => {
    const tiles = quickTiles(
      [albumOf("a1"), albumOf("a2")],
      [playlistOf("p1"), playlistOf("p2")],
      [albumOf("n1"), albumOf("n2"), albumOf("n3")],
    );

    expect(idsOf(tiles)).toEqual(["a1", "a2", "p1", "p2", "n1", "n2"]);
    expect(tiles.map((tile) => tile.kind)).toEqual([
      "album",
      "album",
      "playlist",
      "playlist",
      "album",
      "album",
    ]);
  });

  it("fills the tiles of someone who has played nothing with the albums added last", () => {
    expect(idsOf(quickTiles([], [], [albumOf("n1"), albumOf("n2")]))).toEqual(["n1", "n2"]);
    expect(quickTiles([], [], [])).toEqual([]);
  });

  it("shows an album once, in its first place", () => {
    expect(idsOf(quickTiles([albumOf("a1")], [], [albumOf("n1"), albumOf("a1")]))).toEqual([
      "a1",
      "n1",
    ]);
  });

  it("is the first tiles of the three lists in turn, each once", () => {
    const ids = fc.uniqueArray(fc.constantFrom(..."abcdefghij".split("")), { maxLength: 10 });

    fc.assert(
      fc.property(ids, ids, ids, (rotation, playlists, added) => {
        const tiles = quickTiles(
          rotation.map((id) => albumOf(`album-${id}`)),
          playlists.map((id) => playlistOf(`playlist-${id}`)),
          added.map((id) => albumOf(`album-${id}`)),
        );

        const expected = [
          ...new Set([
            ...rotation.map((id) => `album-${id}`),
            ...playlists.map((id) => `playlist-${id}`),
            ...added.map((id) => `album-${id}`),
          ]),
        ].slice(0, QUICK_TILES);

        expect(idsOf(tiles)).toEqual(expected);
      }),
    );
  });
});
