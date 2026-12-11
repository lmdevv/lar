/**
 * Which shelves the music Home shows, in what order, from `music.library.home` and the shelves
 * built from what a person plays (`music.library.personal`). Each client names and lays out the
 * shelves itself.
 */

import type { PlatformSdk } from "@lar-media/sdk/promise";

type Library = PlatformSdk["music"]["library"];

/** `music.library.home`'s answer: recently added and played albums, recent artists, and totals. */
export type MusicHome = Awaited<ReturnType<Library["home"]>>;

/** `music.library.personal`'s answer: the shelves built from what a person plays. */
export type Personal = Awaited<ReturnType<Library["personal"]>>;

/** A mix Home offers, which `music.library.mix` fills with songs for a day. */
export type Mix = Personal["mixes"][number];

type AlbumCard = MusicHome["recentlyAdded"][number];

type ArtistCard = Personal["topArtists"][number];

type Song = Personal["onRepeat"][number];

/**
 * One shelf of the music Home, with the records it shows:
 *
 * - `rotation` (Back in rotation): the albums played most now, or the albums played last while
 *   there are none.
 * - `onRepeat`: songs played 3 times or more and still played now.
 * - `topArtists`: the artists played most now.
 * - `mixes` (Made for you): mixes to read with `music.library.mix`.
 * - `added` (Recently added): albums newly in the library.
 * - `forgotten` (Forgotten favorites): much-played songs not played in a while.
 * - `neverPlayed`: albums added a while ago that were never played.
 *
 * A song shelf holds its whole list, which its rows play from.
 */
export type HomeShelf =
  | { readonly kind: "rotation"; readonly albums: ReadonlyArray<AlbumCard> }
  | { readonly kind: "onRepeat"; readonly songs: ReadonlyArray<Song> }
  | { readonly kind: "topArtists"; readonly artists: ReadonlyArray<ArtistCard> }
  | { readonly kind: "mixes"; readonly mixes: ReadonlyArray<Mix> }
  | { readonly kind: "added"; readonly albums: ReadonlyArray<AlbumCard> }
  | { readonly kind: "forgotten"; readonly songs: ReadonlyArray<Song> }
  | { readonly kind: "neverPlayed"; readonly albums: ReadonlyArray<AlbumCard> };

/**
 * Home's shelves in order, leaving out any with nothing in it. `personal` is undefined while
 * `music.library.personal` loads or after it failed; Home then has only what
 * `music.library.home` gives it, and Back in rotation shows the albums played last.
 */
export const homeShelves = (
  home: Pick<MusicHome, "recentlyPlayed" | "recentlyAdded">,
  personal: Personal | undefined,
): ReadonlyArray<HomeShelf> => {
  const quickPicks = personal?.quickPicks ?? [];

  const shelves: ReadonlyArray<HomeShelf> = [
    { kind: "rotation", albums: quickPicks.length > 0 ? quickPicks : home.recentlyPlayed },
    { kind: "onRepeat", songs: personal?.onRepeat ?? [] },
    { kind: "topArtists", artists: personal?.topArtists ?? [] },
    { kind: "mixes", mixes: personal?.mixes ?? [] },
    { kind: "added", albums: home.recentlyAdded },
    { kind: "forgotten", songs: personal?.forgotten ?? [] },
    { kind: "neverPlayed", albums: personal?.neverPlayed ?? [] },
  ];

  return shelves.filter((shelf) => sizeOf(shelf) > 0);
};

const sizeOf = (shelf: HomeShelf): number => {
  if ("albums" in shelf) return shelf.albums.length;

  if ("songs" in shelf) return shelf.songs.length;

  return "artists" in shelf ? shelf.artists.length : shelf.mixes.length;
};

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/**
 * The local calendar day `at` (epoch milliseconds) falls in, as `YYYY-MM-DD`: the `day` a mix is
 * read for, which keeps its songs and their order the same all day on this device.
 */
export const localDay = (at: number): string => {
  const date = new Date(at);

  return `${String(date.getFullYear()).padStart(4, "0")}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
};

/** A mix's identity among Home's mixes, as `kind:key`; mixes of different kinds may share a key. */
export const mixId = (mix: Pick<Mix, "kind" | "key">): string => `${mix.kind}:${mix.key}`;
