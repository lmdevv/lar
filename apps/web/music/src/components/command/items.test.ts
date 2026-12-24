import type { SavedStation, Station as BroadcastStation } from "@lar-media/player/radio";
import { Brand } from "effect";
import * as fc from "fast-check";
import { HeartIcon } from "lucide-react";
import { describe, expect, it } from "vitest";

import { asAlbumId, asArtistId, asPlaylistId, asTrackId } from "@/lib/models";
import type { AlbumCard, ArtistCard, Playlist, Track } from "@/lib/models";

import {
  browseItems,
  inlineDetailOf,
  radioGenreForQuery,
  searchItems,
  stationItemId,
  titleOf,
} from "./items";
import type { DirectoryStation, Item } from "./items";

const track = (id: string, title: string, artistName = "Nina Simone"): Track => ({
  id: asTrackId(id),
  title,
  artist: artistName,
  artistId: asArtistId("ar1"),
  album: "Pastel Blues",
  albumId: asAlbumId("al1"),
  trackNumber: 1,
  discNumber: 1,
  durationMs: 600_000,
  codec: "flac",
  lossless: true,
  bitrate: null,
  sampleRate: 44_100,
  bitDepth: 16,
  artUrl: null,
  liked: false,
});

const album = (id: string, title: string, artistName = "Nina Simone"): AlbumCard => ({
  id: asAlbumId(id),
  title,
  artist: artistName,
  artistId: asArtistId("ar1"),
  year: 1965,
  artUrl: null,
  trackCount: 9,
});

const artist = (id: string, name: string): ArtistCard => ({
  id: asArtistId(id),
  name,
  albumCount: 3,
  artUrl: null,
});

const playlist = (id: string, name: string): Playlist => ({
  id: asPlaylistId(id),
  name,
  description: null,
  trackCount: 2,
  durationMs: 300_000,
  artUrls: [],
  updatedAt: 0,
  owner: null,
  visibility: "private",
  sharedWithPeople: false,
  access: "owner",
});

const asStationId = Brand.nominal<SavedStation["id"]>();

const asOwnerId = Brand.nominal<SavedStation["ownerId"]>();

const savedStation = (
  id: string,
  name: string,
  stationuuid: string | null = null,
  favorite = false,
): SavedStation => ({
  id: asStationId(id),
  ownerId: asOwnerId("u1"),
  name,
  stationuuid,
  artUrl: null,
  shared: false,
  canEdit: true,
  favorite,
  lastPlayedAt: null,
});

const directoryStation = (
  stationuuid: string,
  name: string,
  country = "Japan",
  tags: ReadonlyArray<string> = ["jazz"],
): DirectoryStation => ({
  stationuuid,
  name,
  homepageUrl: null,
  faviconUrl: null,
  country,
  countryCode: "",
  language: "english",
  codec: "MP3",
  bitrate: 128,
  isHls: false,
  tags,
});

const broadcastStation = (
  id: string,
  name: string,
  stationuuid: string | null,
  preview: boolean,
): BroadcastStation => ({
  id,
  name,
  artUrl: null,
  stationuuid,
  preview,
});

const action = (id: string, title: string, detail: string): Item => ({
  kind: "action",
  id,
  section: "Commands",
  title,
  detail,
  icon: HeartIcon,
  label: "Open",
  run: () => undefined,
});

const ids = (items: ReadonlyArray<Item>) => items.map((item) => item.id);

describe("titleOf", () => {
  it("names each kind of row", () => {
    const song = track("t1", "Sinnerman");
    const saved = savedStation("s1", "City Jazz", "uuid-1");
    const dir = directoryStation("uuid-2", "Midnight Jazz");

    expect(titleOf({ kind: "now", id: "now", section: "Now playing", track: song })).toBe(
      "Sinnerman",
    );
    expect(titleOf({ kind: "artist", id: "ar", section: "", artist: artist("ar1", "Nina") })).toBe(
      "Nina",
    );
    expect(
      titleOf({
        kind: "station",
        id: stationItemId(saved),
        section: "Top results",
        source: { kind: "saved", station: saved },
      }),
    ).toBe("City Jazz");
    expect(
      titleOf({
        kind: "station",
        id: stationItemId(dir),
        section: "Top results",
        source: { kind: "directory", entry: dir },
      }),
    ).toBe("Midnight Jazz");
    expect(titleOf(action("a", "Shuffle liked songs", ""))).toBe("Shuffle liked songs");
  });
});

describe("stationItemId and radioGenreForQuery", () => {
  it("keeps the same id across directory, preview, and saved stations sharing a stationuuid", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";

    expect(stationItemId(directoryStation(uuid, "Aurora FM"))).toBe(`st-${uuid}`);
    expect(stationItemId(broadcastStation("tmp-1", "Aurora FM", uuid, true))).toBe(`st-${uuid}`);
    expect(stationItemId(savedStation("st-9", "Aurora FM", uuid))).toBe(`st-${uuid}`);
    expect(stationItemId(savedStation("custom-1", "Custom Stream", null))).toBe("st-custom-1");
  });

  it("recognizes supported radio genres and ignores non-genre terms", () => {
    expect(radioGenreForQuery("Jazz")).toBe("jazz");
    expect(radioGenreForQuery("  AMBIENT ")).toBe("ambient");
    expect(radioGenreForQuery("soul")).toBe("soul");
    expect(radioGenreForQuery("Indie")).toBe("indie");
    expect(radioGenreForQuery("Aurora")).toBeNull();
    expect(radioGenreForQuery("bad bu")).toBeNull();
  });
});

describe("inlineDetailOf", () => {
  it("hides repeated artist names when a single matching artist row is present", () => {
    const items: ReadonlyArray<Item> = [
      { kind: "artist", id: "ar-1", section: "Top results", artist: artist("ar1", "Bad Bunny") },
      {
        kind: "album",
        id: "al-1",
        section: "Top results",
        album: album("al1", "YHLQMDLG", "Bad Bunny"),
      },
      {
        kind: "track",
        id: "tr-1",
        section: "Top results",
        track: track("tr1", "Andrea", "Bad Bunny"),
        tracks: [],
      },
    ];

    expect(items.map((item) => inlineDetailOf(item, items))).toEqual([null, null, null]);
  });

  it("uses short country names for directory matches", () => {
    const entry = {
      ...directoryStation(
        "u1",
        "Jazz London",
        "The United Kingdom Of Great Britain And Northern Ireland",
      ),
      countryCode: "GB",
    };

    const items = searchItems({
      query: "Jazz",
      results: undefined,
      playlists: [],
      actions: [],
      directoryStations: [entry],
    });

    expect(items.map((item) => inlineDetailOf(item, items))).toEqual(["UK"]);
  });

  it("names the artist once for a matching album and its songs", () => {
    const items = searchItems({
      query: "Pastel Blues",
      results: {
        artists: [],
        albums: [album("a", "Pastel Blues")],
        tracks: [track("s", "Sinnerman")],
      },
      playlists: [],
      actions: [],
    });

    expect(items.map((item) => inlineDetailOf(item, items))).toEqual(["Nina Simone", null]);
  });

  it("shows disambiguating artist or country when multiple artists or stations appear", () => {
    const items: ReadonlyArray<Item> = [
      { kind: "album", id: "al-1", section: "Top results", album: album("al1", "Jazz", "Queen") },
      { kind: "playlist", id: "pl-1", section: "Top results", playlist: playlist("p1", "House") },
      {
        kind: "station",
        id: "st-u1",
        section: "Top results",
        source: { kind: "directory", entry: directoryStation("u1", "Midnight Jazz", "Japan") },
      },
    ];

    expect(items.map((item) => inlineDetailOf(item, items))).toEqual(["Queen", null, "Japan"]);
  });
});

describe("browseItems", () => {
  const actions = [action("open-queue", "Open the queue", "See and change what plays next")];

  it("leads with the song playing, then two recent playlists and albums, then the actions", () => {
    const items = browseItems({
      track: track("t1", "Sinnerman"),
      playlists: [playlist("p1", "Mix"), playlist("p2", "Focus"), playlist("p3", "Runs")],
      recentlyPlayed: [album("a1", "Pastel Blues"), album("a2", "Wild"), album("a3", "Silk")],
      actions,
    });

    expect(ids(items)).toEqual(["now", "pl-p1", "pl-p2", "al-a1", "al-a2", "open-queue"]);
    expect(items.map((item) => item.section)).toEqual([
      "Now playing",
      "Recent",
      "Recent",
      "Recent",
      "Recent",
      "Commands",
    ]);
  });

  it("leads with the current broadcast and deduplicates recent stations against it", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const aurora = savedStation("s1", "Aurora FM", uuid, true);
    const loft = savedStation("s2", "The Loft", "22222222-2222-4222-8222-222222222222");

    const items = browseItems({
      track: track("t1", "Paused song"),
      broadcast: broadcastStation("s1", "Aurora FM", uuid, false),
      savedStations: [aurora, loft],
      recentStations: [aurora, loft],
      playlists: [],
      recentlyPlayed: [],
      actions,
    });

    expect(ids(items)).toEqual([
      `st-${uuid}`,
      "st-22222222-2222-4222-8222-222222222222",
      "open-queue",
    ]);
    expect(items[0]?.section).toBe("Now playing");
    expect(items[0]?.kind === "station" ? items[0].source.kind : null).toBe("saved");
    expect(items[1]?.section).toBe("Recent");
  });

  it("shows a live preview broadcast in Now playing before it is saved", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";

    const items = browseItems({
      track: null,
      broadcast: broadcastStation("prev-1", "Aurora FM", uuid, true),
      savedStations: [],
      recentStations: [],
      playlists: [],
      recentlyPlayed: [],
      actions,
    });

    expect(ids(items)).toEqual([`st-${uuid}`, "open-queue"]);
    expect(items[0]?.kind === "station" ? items[0].source.kind : null).toBe("preview");
  });

  it("has no now-playing row when nothing is loaded", () => {
    expect(ids(browseItems({ track: null, playlists: [], recentlyPlayed: [], actions }))).toEqual([
      "open-queue",
    ]);
  });
});

describe("searchItems", () => {
  const actions = [
    action("open-queue", "Open the queue", "See and change what plays next in the queue"),
    action("new-playlist", "New playlist", "Create a playlist"),
    action("go-playlists", "Playlists", "Open Playlists"),
    action("shuffle-liked", "Shuffle liked songs", "Play your liked songs in random order"),
  ];

  it("caps library results per kind and keeps the whole result list for each song", () => {
    const tracks = [1, 2, 3, 4, 5].map((n) => track(`t${n}`, `Song ${n}`));

    const items = searchItems({
      query: "zzz",
      results: {
        artists: [artist("r1", "A"), artist("r2", "B"), artist("r3", "C")],
        albums: [1, 2, 3, 4].map((n) => album(`a${n}`, `Album ${n}`)),
        tracks,
      },
      playlists: [],
      actions,
    });

    expect(ids(items)).toEqual([
      "ar-r1",
      "ar-r2",
      "al-a1",
      "al-a2",
      "al-a3",
      "tr-t1",
      "tr-t2",
      "tr-t3",
      "tr-t4",
    ]);
    expect(items.every((item) => item.section === "Top results")).toBe(true);

    const [, , , , , first] = items;
    expect(first?.kind === "track" ? first.tracks : null).toEqual(tracks);
  });

  it("matches playlists by name, ignoring accents and case", () => {
    const items = searchItems({
      query: "cafe",
      results: { artists: [], albums: [], tracks: [] },
      playlists: [playlist("p1", "Café Mornings"), playlist("p2", "Runs")],
      actions: [],
    });

    expect(ids(items)).toEqual(["pl-p1"]);
  });

  it("shows only matching actions while library results load", () => {
    const items = searchItems({ query: "queue", results: undefined, playlists: [], actions });

    expect(ids(items)).toEqual(["open-queue"]);
  });

  it("ranks a title prefix over a word prefix over a match anywhere", () => {
    const items = searchItems({ query: "pla", results: undefined, playlists: [], actions });

    expect(ids(items)).toEqual(["go-playlists", "new-playlist", "open-queue", "shuffle-liked"]);
  });

  it("finds an action by its hidden keywords without showing them", () => {
    const songs: Item = {
      kind: "action",
      id: "go-tracks.list",
      section: "Go to",
      title: "Songs",
      detail: "Open Songs",
      keywords: "tracks.list",
      icon: HeartIcon,
      label: "Open",
      run: () => undefined,
    };

    expect(
      ids(searchItems({ query: "tracks", results: undefined, playlists: [], actions: [songs] })),
    ).toEqual(["go-tracks.list"]);
  });

  it("needs every word of the query somewhere in the title or keywords", () => {
    expect(
      ids(searchItems({ query: "liked random", results: undefined, playlists: [], actions })),
    ).toEqual(["shuffle-liked"]);
    expect(
      ids(searchItems({ query: "new queue", results: undefined, playlists: [], actions })),
    ).toEqual([]);
  });

  it("mixes playlists and directory stations with exact title matches first and deduplicates by stationuuid", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const saved = savedStation("s1", "Aurora FM", uuid);
    const dir = directoryStation(uuid, "Aurora FM", "Norway", ["ambient"]);

    const beforeSave = searchItems({
      query: "Aurora",
      results: { artists: [], albums: [], tracks: [] },
      playlists: [playlist("p1", "Aurora")],
      savedStations: [],
      directoryStations: [dir, dir],
      actions: [],
    });

    expect(ids(beforeSave)).toEqual(["pl-p1", `st-${uuid}`]);
    expect(beforeSave[1]?.kind === "station" ? beforeSave[1].source.kind : null).toBe("directory");

    const afterSave = searchItems({
      query: "Aurora",
      results: { artists: [], albums: [], tracks: [] },
      playlists: [playlist("p1", "Aurora")],
      savedStations: [saved],
      directoryStations: [dir],
      actions: [],
    });

    expect(ids(afterSave)).toEqual(["pl-p1", `st-${uuid}`]);
    const [, savedRow] = afterSave;

    expect(savedRow?.kind === "station" ? savedRow.source.kind : null).toBe("saved");
    expect(savedRow === undefined ? null : inlineDetailOf(savedRow, afterSave)).toBe("Norway");
  });

  it("ranks title matches ahead of genre-only directory hits and matches saved stations by genre", () => {
    const cityUuid = "11111111-1111-4111-8111-111111111111";
    const loftUuid = "22222222-2222-4222-8222-222222222222";
    const brasilUuid = "33333333-3333-4333-8333-333333333333";

    const items = searchItems({
      query: "jazz",
      results: {
        artists: [artist("ar1", "Jazzanova")],
        albums: [album("al1", "Jazz", "Queen")],
        tracks: [track("tr1", "Jazz (We've Got)", "A Tribe Called Quest")],
      },
      playlists: [],
      savedStations: [
        savedStation("s1", "City Jazz", cityUuid),
        savedStation("s2", "The Loft", loftUuid),
      ],
      directoryStations: [
        directoryStation(brasilUuid, "Jazz Brasil", "Brazil", ["jazz"]),
        directoryStation(cityUuid, "City Jazz", "United States", ["jazz"]),
        directoryStation(loftUuid, "The Loft", "United Kingdom", ["jazz"]),
      ],
      actions: [],
    });

    expect(items.map(titleOf)).toEqual([
      "Jazz",
      "Jazzanova",
      "Jazz (We've Got)",
      "Jazz Brasil",
      "City Jazz",
      "The Loft",
    ]);
    expect(ids(items)).toEqual([
      "al-al1",
      "ar-ar1",
      "tr-tr1",
      `st-${brasilUuid}`,
      `st-${cityUuid}`,
      `st-${loftUuid}`,
    ]);
  });

  it("keeps library title matches above directory prefixes and skips redundant countries", () => {
    const items = searchItems({
      query: "Blue",
      results: { artists: [], albums: [album("a", "Vienna Blue")], tracks: [] },
      playlists: [],
      actions: [],
      directoryStations: [directoryStation("u", "Blues Radio Greece", "Greece")],
    });

    expect(items.map(titleOf)).toEqual(["Vienna Blue", "Blues Radio Greece"]);
    expect(items.map((item) => inlineDetailOf(item, items))).toEqual(["Nina Simone", null]);
  });

  it("matches the live broadcast on 'now playing' without duplicating it", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const saved = savedStation("s1", "Aurora FM", uuid);

    const items = searchItems({
      query: "now playing",
      results: { artists: [], albums: [], tracks: [] },
      playlists: [],
      broadcast: broadcastStation("s1", "Aurora FM", uuid, false),
      savedStations: [saved],
      directoryStations: [directoryStation(uuid, "Aurora FM", "Norway")],
      actions: [],
    });

    expect(ids(items)).toEqual([`st-${uuid}`]);
  });

  it("never emits duplicate row ids or duplicate stationuuids across station sources", () => {
    const uuidArb = fc.constantFrom(
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.constantFrom("s1", "s2", "s3"),
            name: fc.constantFrom("Aurora FM", "Jazz Radio", "The Loft"),
            uuid: fc.option(uuidArb, { nil: null }),
          }),
          { maxLength: 6 },
        ),
        fc.array(
          fc.record({
            uuid: uuidArb,
            name: fc.constantFrom("Aurora FM", "Jazz Radio", "The Loft"),
          }),
          { maxLength: 6 },
        ),
        fc.constantFrom("aurora", "jazz", "now playing"),
        (savedInput, dirInput, query) => {
          const saved = savedInput.map((row) => savedStation(row.id, row.name, row.uuid));
          const dir = dirInput.map((row) => directoryStation(row.uuid, row.name));

          const live =
            saved[0] !== undefined
              ? broadcastStation(saved[0].id, saved[0].name, saved[0].stationuuid, false)
              : null;

          const items = searchItems({
            query,
            results: { artists: [], albums: [], tracks: [] },
            playlists: [],
            broadcast: live,
            savedStations: saved,
            directoryStations: dir,
            actions: [],
          });

          const rowIds = ids(items);
          expect(new Set(rowIds).size).toBe(rowIds.length);

          const uuids = items.flatMap((item) => {
            if (item.kind !== "station") return [];

            const uuid =
              item.source.kind === "directory"
                ? item.source.entry.stationuuid
                : item.source.station.stationuuid;

            return uuid === null ? [] : [uuid];
          });

          expect(new Set(uuids).size).toBe(uuids.length);
        },
      ),
    );
  });
});
