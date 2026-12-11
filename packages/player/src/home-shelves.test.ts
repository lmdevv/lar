import { Brand } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { homeShelves, localDay, mixId } from "./home-shelves";
import type { Mix, MusicHome, Personal } from "./home-shelves";

type AlbumCard = MusicHome["recentlyAdded"][number];

type ArtistCard = Personal["topArtists"][number];

type Song = Personal["onRepeat"][number];

const asAlbumId = Brand.nominal<AlbumCard["id"]>();

const asArtistId = Brand.nominal<ArtistCard["id"]>();

const asTrackId = Brand.nominal<Song["id"]>();

const albumOf = (title: string): AlbumCard => ({
  id: asAlbumId(`al-${title}`),
  title,
  artist: "Massive Attack",
  artistId: asArtistId("ar-Massive Attack"),
  year: 1991,
  artUrl: null,
  trackCount: 9,
});

const artistOf = (name: string): ArtistCard => ({
  id: asArtistId(`ar-${name}`),
  name,
  albumCount: 1,
  artUrl: null,
});

const songOf = (title: string): Song => ({
  id: asTrackId(`t-${title}`),
  title,
  artist: "Massive Attack",
  artistId: asArtistId("ar-Massive Attack"),
  album: "Blue Lines",
  albumId: asAlbumId("al-Blue Lines"),
  trackNumber: null,
  discNumber: null,
  durationMs: 240_000,
  codec: "flac",
  lossless: true,
  bitrate: null,
  sampleRate: null,
  bitDepth: null,
  artUrl: null,
  liked: false,
});

const home = {
  recentlyPlayed: [albumOf("Mezzanine"), albumOf("Protection")],
  recentlyAdded: [albumOf("Heligoland")],
};

const mix: Mix = { kind: "genre", key: "Trip-Hop", title: "Trip-Hop Mix", artUrl: null };

const nothingPlayed: Personal = {
  quickPicks: [],
  onRepeat: [],
  topArtists: [],
  forgotten: [],
  neverPlayed: [],
  mixes: [],
};

const listened: Personal = {
  quickPicks: [albumOf("Blue Lines")],
  onRepeat: [songOf("Teardrop"), songOf("Angel")],
  topArtists: [artistOf("Portishead")],
  forgotten: [songOf("Unfinished Sympathy")],
  neverPlayed: [albumOf("100th Window")],
  mixes: [mix],
};

const kindsOf = (personal: Personal | undefined) =>
  homeShelves(home, personal).map((shelf) => shelf.kind);

describe("homeShelves", () => {
  it("shows every shelf in Home's order once you have listened", () => {
    expect(homeShelves(home, listened)).toEqual([
      { kind: "rotation", albums: listened.quickPicks },
      { kind: "onRepeat", songs: listened.onRepeat },
      { kind: "topArtists", artists: listened.topArtists },
      { kind: "mixes", mixes: listened.mixes },
      { kind: "added", albums: home.recentlyAdded },
      { kind: "forgotten", songs: listened.forgotten },
      { kind: "neverPlayed", albums: listened.neverPlayed },
    ]);
  });

  it("fills Back in rotation with the albums played last while there are no picks", () => {
    for (const personal of [undefined, nothingPlayed]) {
      expect(homeShelves(home, personal)[0]).toEqual({
        kind: "rotation",
        albums: home.recentlyPlayed,
      });
    }
  });

  it("shows only what Home's own answer gives while the personal shelves load or fail", () => {
    expect(kindsOf(undefined)).toEqual(["rotation", "added"]);
  });

  it("leaves out each shelf with nothing in it, so a new person sees Never played alone", () => {
    const fresh = { recentlyPlayed: [], recentlyAdded: [] };
    const neverPlayed = [albumOf("Mezzanine")];

    expect(homeShelves(fresh, { ...nothingPlayed, neverPlayed })).toEqual([
      { kind: "neverPlayed", albums: neverPlayed },
    ]);
    expect(homeShelves(fresh, undefined)).toEqual([]);
  });

  it("keeps the whole list of a song shelf, which its rows play from", () => {
    const onRepeat = Array.from({ length: 20 }, (_, index) => songOf(`Song ${String(index)}`));

    expect(homeShelves(home, { ...nothingPlayed, onRepeat })[1]).toEqual({
      kind: "onRepeat",
      songs: onRepeat,
    });
  });
});

describe("localDay", () => {
  it("names the local calendar day, padded", () => {
    expect(localDay(new Date(2026, 0, 5, 0, 0).getTime())).toBe("2026-01-05");
    expect(localDay(new Date(2026, 11, 31, 23, 59, 59, 999).getTime())).toBe("2026-12-31");
  });

  it("is the same from the day's first moment to its last, and changes at midnight", () => {
    const start = new Date(2026, 6, 14).getTime();
    const next = new Date(2026, 6, 15).getTime();

    expect(localDay(start)).toBe("2026-07-14");
    expect(localDay(next - 1)).toBe("2026-07-14");
    expect(localDay(next)).toBe("2026-07-15");
  });

  it("reads back as the local date it came from", () => {
    fc.assert(
      fc.property(
        fc.date({ min: new Date(1970, 0, 1), max: new Date(9999, 11, 31), noInvalidDate: true }),
        (date) => {
          const day = localDay(date.getTime());
          const [year, month, dayOfMonth] = day.split("-").map(Number);

          expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
          expect([year, month, dayOfMonth]).toEqual([
            date.getFullYear(),
            date.getMonth() + 1,
            date.getDate(),
          ]);
        },
      ),
    );
  });
});

describe("mixId", () => {
  it("tells mixes of different kinds with the same key apart", () => {
    expect(mixId({ kind: "artist", key: "1990" })).not.toBe(mixId({ kind: "decade", key: "1990" }));
    expect(mixId(mix)).toBe(mixId({ ...mix }));
  });
});
