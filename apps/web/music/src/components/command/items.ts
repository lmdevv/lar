import type {
  SavedStation,
  Station as BroadcastStation,
  useRadioLibrary,
} from "@lar-media/player/radio";
import type { Hotkey } from "@tanstack/react-hotkeys";
import type { LucideIcon } from "lucide-react";

import type {
  AlbumCard as Album,
  ArtistCard as Artist,
  Playlist,
  SearchResults,
  Track,
} from "@/lib/models";
import { foldSearchText } from "@/lib/search-text";

/** One station returned by Radio Browser directory search. */
export type DirectoryStation = NonNullable<ReturnType<typeof useRadioLibrary>["results"]>[number];

/** Where a station row came from: the listener's saved library, the directory, or a live preview. */
export type StationSource =
  | {
      readonly kind: "saved";
      readonly station: SavedStation;
      readonly directory?: DirectoryStation | undefined;
    }
  | { readonly kind: "directory"; readonly entry: DirectoryStation }
  | { readonly kind: "preview"; readonly station: BroadcastStation };

/**
 * One row in the command menu: the song or broadcast playing, a library record, a radio station,
 * or a built-in action. `id` is unique across the list and stable across directory-to-saved
 * transitions when `stationuuid` is present.
 */
export type Item =
  | { readonly kind: "now"; readonly id: string; readonly section: string; readonly track: Track }
  | { readonly kind: "album"; readonly id: string; readonly section: string; readonly album: Album }
  | {
      readonly kind: "artist";
      readonly id: string;
      readonly section: string;
      readonly artist: Artist;
    }
  | {
      readonly kind: "track";
      readonly id: string;
      readonly section: string;
      readonly track: Track;
      readonly tracks: ReadonlyArray<Track>;
    }
  | {
      readonly kind: "playlist";
      readonly id: string;
      readonly section: string;
      readonly playlist: Playlist;
    }
  | {
      readonly kind: "station";
      readonly id: string;
      readonly section: string;
      readonly source: StationSource;
    }
  | {
      readonly kind: "action";
      readonly id: string;
      readonly section: string;
      readonly title: string;
      readonly detail: string;
      /** More words search matches, never shown, such as a screen's command name. */
      readonly keywords?: string;
      readonly icon: LucideIcon;
      /** The key that runs it outside the menu too. */
      readonly shortcut?: Hotkey | undefined;
      readonly label: string;
      readonly run: () => void;
    };

const RADIO_GENRES: ReadonlySet<string> = new Set([
  "acoustic",
  "ambient",
  "blues",
  "chill",
  "classical",
  "country",
  "dance",
  "disco",
  "electronic",
  "folk",
  "funk",
  "gospel",
  "hip hop",
  "hip-hop",
  "house",
  "indie",
  "jazz",
  "latin",
  "lo-fi",
  "lofi",
  "metal",
  "news",
  "pop",
  "punk",
  "r&b",
  "reggae",
  "rock",
  "soul",
  "sports",
  "talk",
  "techno",
  "trance",
]);

/** The folded radio genre when `query` names a supported genre tag, else null. */
export const radioGenreForQuery = (query: string): string | null => {
  const folded = foldSearchText(query).trim().replace(/\s+/gu, " ");

  return RADIO_GENRES.has(folded) ? folded : null;
};

/** The row's main line: the record's name, the station's name, or the action's title. */
export const titleOf = (item: Item): string => {
  switch (item.kind) {
    case "now":
    case "track":
      return item.track.title;
    case "album":
      return item.album.title;
    case "artist":
      return item.artist.name;
    case "playlist":
      return item.playlist.name;
    case "station":
      return item.source.kind === "directory" ? item.source.entry.name : item.source.station.name;
    case "action":
      return item.title;
    default:
      return "";
  }
};

const artistOf = (item: Item) => {
  if (item.kind === "album") return item.album.artist;

  if (item.kind === "track" || item.kind === "now") return item.track.artist;

  return null;
};

const countryNames = new Intl.DisplayNames(["en"], {
  type: "region",
  style: "short",
  fallback: "none",
});

/** Show a station's country or a record's artist. In a single-artist list, name the artist once. */
export const inlineDetailOf = (item: Item, items: ReadonlyArray<Item>): string | null => {
  if (item.kind === "station") {
    const { source } = item;

    if (source.kind === "preview") return null;
    const entry = source.kind === "directory" ? source.entry : source.directory;

    if (!entry) return null;

    const name = /^[A-Z]{2}$/u.test(entry.countryCode)
      ? countryNames.of(entry.countryCode)
      : undefined;

    const country = name ?? entry.country;

    if (!country || normalizeTerm(titleOf(item)).split(" ").includes(normalizeTerm(country)))
      return null;

    return country;
  }

  const artist = artistOf(item);

  if (artist === null || artist === "") return null;

  const mixed = items.some((other) => {
    const name = artistOf(other);

    return name !== null && name !== artist;
  });

  if (mixed) return artist;

  if (items.some((other) => other.kind === "artist" && other.artist.name === artist)) return null;

  return items.find((other) => artistOf(other) === artist) === item ? artist : null;
};

const normalizeTerm = (text: string) => foldSearchText(text).trim().replace(/\s+/gu, " ");

type StationItem = Extract<Item, { kind: "station" }>;

type StationId =
  | Pick<BroadcastStation, "id" | "stationuuid">
  | Pick<DirectoryStation, "stationuuid">;

/** Directory and saved results share an identity so saving keeps the selection. */
export const stationItemId = (station: StationId): string =>
  `st-${"id" in station ? (station.stationuuid ?? station.id) : station.stationuuid}`;

interface RadioItems {
  readonly broadcast?: BroadcastStation | null;
  readonly savedStations?: ReadonlyArray<SavedStation>;
  readonly directoryStations?: ReadonlyArray<DirectoryStation>;
}

const stationItems = ({
  broadcast,
  savedStations = [],
  directoryStations = [],
}: RadioItems): ReadonlyArray<StationItem> => {
  const rows = new Map<string, StationItem>();
  const liveId = broadcast ? stationItemId(broadcast) : null;

  const add = (id: string, source: StationSource) => {
    rows.set(id, {
      kind: "station",
      id,
      section: id === liveId ? "Now playing" : "Top results",
      source,
    });
  };

  for (const entry of directoryStations) add(stationItemId(entry), { kind: "directory", entry });

  for (const station of savedStations) {
    const id = stationItemId(station);
    const hit = rows.get(id)?.source;

    if (hit?.kind === "saved") continue;
    add(id, {
      kind: "saved",
      station,
      directory: hit?.kind === "directory" ? hit.entry : undefined,
    });
  }

  if (broadcast && liveId !== null && !rows.has(liveId))
    add(liveId, { kind: "preview", station: broadcast });

  return [...rows.values()];
};

/** A broadcast takes the place of the queued song in Now Playing. */
export const browseItems = ({
  track,
  broadcast = null,
  savedStations = [],
  recentStations = [],
  playlists,
  recentlyPlayed,
  actions,
}: RadioItems & {
  readonly track: Track | null;
  readonly recentStations?: ReadonlyArray<SavedStation>;
  readonly playlists: ReadonlyArray<Playlist>;
  readonly recentlyPlayed: ReadonlyArray<Album>;
  readonly actions: ReadonlyArray<Item>;
}): ReadonlyArray<Item> => {
  const rows: Array<Item> = [];

  if (broadcast) {
    const id = stationItemId(broadcast);

    const saved =
      savedStations.find((station) => stationItemId(station) === id) ??
      recentStations.find((station) => stationItemId(station) === id);

    rows.push({
      kind: "station",
      section: "Now playing",
      id,
      source: saved ? { kind: "saved", station: saved } : { kind: "preview", station: broadcast },
    });
  } else if (track) rows.push({ kind: "now", id: "now", section: "Now playing", track });

  for (const playlist of playlists.slice(0, 2))
    rows.push({ kind: "playlist", id: `pl-${playlist.id}`, section: "Recent", playlist });

  for (const album of recentlyPlayed.slice(0, 2))
    rows.push({ kind: "album", id: `al-${album.id}`, section: "Recent", album });

  const recent = stationItems({ broadcast, savedStations: recentStations }).filter(
    (station) => station.section !== "Now playing",
  );

  for (const item of recent.slice(0, 2)) rows.push({ ...item, section: "Recent" });

  return [...rows, ...actions];
};

/** Title matches lead. Equal scores keep the catalog's order within each result type. */
export const searchItems = ({
  query,
  results,
  playlists,
  nowTrack = null,
  actions,
  ...radio
}: RadioItems & {
  readonly query: string;
  readonly results: SearchResults | undefined;
  readonly playlists: ReadonlyArray<Playlist>;
  readonly nowTrack?: Track | null;
  readonly actions: ReadonlyArray<Item>;
}): ReadonlyArray<Item> => {
  const term = normalizeTerm(query);
  const words = term.split(" ");
  const matches = (value: string) => words.every((word) => value.includes(word));
  const rank = { exact: 6, prefix: 5, word: 4, stationWord: 3, contains: 2, related: 1 } as const;
  const ranked: Array<{ item: Item; rank: number }> = [];

  const add = (item: Item, metadata = "", catalogHit = false) => {
    const title = normalizeTerm(titleOf(item));
    const station = item.kind === "station";
    const now = item.section === "Now playing" && term.length > 1 && matches("now playing");

    if (title === term) ranked.push({ item, rank: rank.exact });
    else if (now || title.startsWith(term))
      ranked.push({ item, rank: station && !now ? rank.word : rank.prefix });
    else if (words.every((part) => title.split(" ").some((word) => word.startsWith(part))))
      ranked.push({ item, rank: station ? rank.stationWord : rank.word });
    else if (matches(title)) ranked.push({ item, rank: rank.contains });
    else if (catalogHit || matches(`${title} ${normalizeTerm(metadata)}`))
      ranked.push({ item, rank: rank.related });
  };

  const section = "Top results";
  const current = radio.broadcast ? null : nowTrack;

  if (current)
    add(
      { kind: "now", id: "now", section: "Now playing", track: current },
      `${current.artist} ${current.album}`,
      results?.tracks.some((track) => track.id === current.id),
    );

  if (results) {
    for (const artist of results.artists.slice(0, 2))
      add({ kind: "artist", id: `ar-${artist.id}`, section, artist }, "", true);

    for (const album of results.albums.slice(0, 3))
      add({ kind: "album", id: `al-${album.id}`, section, album }, "", true);

    for (const track of results.tracks.slice(0, 4)) {
      if (track.id !== current?.id)
        add(
          { kind: "track", id: `tr-${track.id}`, section, track, tracks: results.tracks },
          "",
          true,
        );
    }
  }

  for (const playlist of playlists)
    add({ kind: "playlist", id: `pl-${playlist.id}`, section, playlist });
  const stations = stationItems(radio);

  for (const item of stations) {
    if (item.source.kind !== "directory")
      add(item, "", item.source.kind === "saved" && item.source.directory !== undefined);
  }

  for (const item of actions) {
    if (item.kind === "action") add(item, `${item.detail} ${item.keywords ?? ""}`);
  }

  for (const item of stations) {
    if (item.source.kind === "directory") add(item, "", true);
  }

  const rows: Array<Item> = [];
  let playlistCount = 0;
  let stationCount = 0;

  for (const { item } of ranked.toSorted((a, b) => b.rank - a.rank)) {
    if (item.kind === "playlist" && (playlistCount += 1) > 2) continue;

    if (item.kind === "station" && (stationCount += 1) > 6) continue;
    rows.push(item);
  }

  return rows;
};
