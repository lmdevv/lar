import type { AlbumCard, ArtistCard, Home, Mix, Personal, Track } from "./models";

/** A shelf of albums: what you play again, what was added, and what you never played. */
type AlbumShelf = {
  readonly kind: "albums";
  readonly key: "rotation" | "added" | "neverPlayed";
  readonly title: string;
  readonly albums: ReadonlyArray<AlbumCard>;
};

/** A shelf of songs, whose rows play the whole list from the one tapped. */
type SongShelf = {
  readonly kind: "songs";
  readonly key: "onRepeat" | "forgotten";
  readonly title: string;
  readonly songs: ReadonlyArray<Track>;
};

/** One shelf of Home, with the records it draws. */
export type HomeShelf =
  | AlbumShelf
  | SongShelf
  | {
      readonly kind: "artists";
      readonly key: "topArtists";
      readonly title: string;
      readonly artists: ReadonlyArray<ArtistCard>;
    }
  | {
      readonly kind: "mixes";
      readonly key: "mixes";
      readonly title: string;
      readonly mixes: ReadonlyArray<Mix>;
    };

/**
 * Home's shelves above Recently played, in order, leaving out any with nothing in it. "Back in
 * rotation" holds the albums you play most now, or, until you have any, the albums you played
 * last. Before the shelves built from what you play answer (`personal` undefined), Home has only
 * what `music.library.home` gives it.
 */
export const homeShelves = (
  home: Pick<Home, "recentlyPlayed" | "recentlyAdded">,
  personal: Personal | undefined,
): ReadonlyArray<HomeShelf> => {
  const quickPicks = personal?.quickPicks ?? [];

  const shelves: ReadonlyArray<HomeShelf> = [
    {
      kind: "albums",
      key: "rotation",
      title: "Back in rotation",
      albums: quickPicks.length > 0 ? quickPicks : home.recentlyPlayed,
    },
    { kind: "songs", key: "onRepeat", title: "On repeat", songs: personal?.onRepeat ?? [] },
    {
      kind: "artists",
      key: "topArtists",
      title: "Top artists",
      artists: personal?.topArtists ?? [],
    },
    { kind: "mixes", key: "mixes", title: "Made for you", mixes: personal?.mixes ?? [] },
    { kind: "albums", key: "added", title: "Recently added", albums: home.recentlyAdded },
    {
      kind: "songs",
      key: "forgotten",
      title: "Forgotten favorites",
      songs: personal?.forgotten ?? [],
    },
    {
      kind: "albums",
      key: "neverPlayed",
      title: "Never played",
      albums: personal?.neverPlayed ?? [],
    },
  ];

  return shelves.filter((shelf) => sizeOf(shelf) > 0);
};

const sizeOf = (shelf: HomeShelf): number => {
  if (shelf.kind === "albums") return shelf.albums.length;

  if (shelf.kind === "songs") return shelf.songs.length;

  return shelf.kind === "artists" ? shelf.artists.length : shelf.mixes.length;
};

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/**
 * The local calendar day `at` falls in, as `YYYY-MM-DD`: the `day` a mix is read for, which keeps
 * its songs and their order the same all day on this phone.
 */
export const localDay = (at: number): string => {
  const date = new Date(at);

  return `${String(date.getFullYear()).padStart(4, "0")}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
};

/** A mix's identity among Home's mixes. */
export const mixId = (mix: Pick<Mix, "kind" | "key">): string => `${mix.kind}:${mix.key}`;
