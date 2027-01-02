import { asAlbumId, asArtistId, asPlaylistId, asTrackId } from "@lar-media/music-core/models";
import type { HomeShelf } from "@lar-media/player/home-shelves";
import { describe, expect, it } from "vitest";

import { pickStartIndex, tvMusicStorageKey } from "./player-helpers";
import {
  albumRoute,
  artistRoute,
  clampSeekPosition,
  collectionMeta,
  formatClock,
  formatDurationShort,
  parseMusicDetailKind,
  playlistRoute,
} from "./routes";
import {
  firstShelfArtUrl,
  fitWholeRows,
  fitWholeShelves,
  lyricLineOpacity,
  nextStreamQuality,
  orderHomeShelves,
  resolveArtUrls,
  sameArtUrl,
  songArtistAlbum,
  songGridColumns,
  splitPlainLyrics,
  trackArtistSubtitle,
} from "./shelves";

const fakeArtist = (id: string, artUrl: string | null = null) => ({
  id: asArtistId(id),
  name: id,
  albumCount: 2,
  artUrl,
});

const fakeAlbum = (id: string, artUrl: string | null = null) => ({
  id: asAlbumId(id),
  title: id,
  artist: "Artist",
  artistId: asArtistId("ar_1"),
  year: 2020,
  artUrl,
  trackCount: 4,
});

const fakeSong = (id: string) => ({
  id: asTrackId(id),
  title: id,
  artist: "Andy G. Cohen",
  artistId: asArtistId("ar_1"),
  album: "Prisma",
  albumId: asAlbumId("al_1"),
  trackNumber: 1,
  discNumber: 1,
  durationMs: 180_000,
  codec: "flac",
  lossless: true,
  bitrate: null,
  sampleRate: null,
  bitDepth: null,
  artUrl: "/art/prisma",
  liked: false,
});

describe("TV Music routes and formatting", () => {
  it("builds detail routes for albums, artists, and playlists", () => {
    expect(albumRoute(asAlbumId("al_1"))).toBe("/detail/album/al_1");
    expect(artistRoute(asArtistId("ar_2"))).toBe("/detail/artist/ar_2");
    expect(playlistRoute(asPlaylistId("pl_3"))).toBe("/detail/playlist/pl_3");
  });

  it("validates detail kinds strictly", () => {
    expect(parseMusicDetailKind("album")).toBe("album");
    expect(parseMusicDetailKind("artist")).toBe("artist");
    expect(parseMusicDetailKind("playlist")).toBe("playlist");
    expect(parseMusicDetailKind("track")).toBeNull();
    expect(parseMusicDetailKind(undefined)).toBeNull();
  });

  it("formats song clocks cleanly", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(-5000)).toBe("0:00");
    expect(formatClock(65_000)).toBe("1:05");
    expect(formatClock(3_661_000)).toBe("1:01:01");
  });

  it("formats short collection durations and metadata lines", () => {
    expect(formatDurationShort(0)).toBe("");
    expect(formatDurationShort(10_000)).toBe("1m");
    expect(formatDurationShort(12 * 60_000)).toBe("12m");
    expect(formatDurationShort(120 * 60_000)).toBe("2h");
    expect(formatDurationShort(75 * 60_000)).toBe("1h 15m");

    expect(collectionMeta({ year: 2010, songCount: 8, durationMs: 12 * 60_000 })).toBe(
      "2010 · 8 songs · 12m",
    );
    expect(collectionMeta({ year: null, songCount: 1, durationMs: 0 })).toBe("1 song");
  });

  it("clamps seek targets into track bounds", () => {
    expect(clampSeekPosition(-10_000, 180_000)).toBe(0);
    expect(clampSeekPosition(45_000, 180_000)).toBe(45_000);
    expect(clampSeekPosition(240_000, 180_000)).toBe(180_000);
  });

  it("builds SecureStore-safe per-server and per-user storage keys", () => {
    const key = tvMusicStorageKey("tv.music.resume", "https://lar.local:8443", "user:1/a");
    const other = tvMusicStorageKey("tv.music.resume", "https://lar.local:8443", "user:2/b");

    expect(key).toMatch(/^[A-Za-z0-9._-]+$/u);
    expect(key).not.toBe(other);
  });

  it("picks a random start index when shuffling a whole list and preserves explicit indices", () => {
    expect(pickStartIndex(10, undefined, true, () => 0.72)).toBe(7);
    expect(pickStartIndex(10, undefined, false, () => 0.72)).toBe(0);
    expect(pickStartIndex(10, 3, true, () => 0.72)).toBe(3);
    expect(pickStartIndex(0, undefined, true, () => 0.5)).toBe(0);
  });

  it("moves sparse home shelves below fuller ones in stable order", () => {
    const shelves: ReadonlyArray<HomeShelf> = [
      { kind: "topArtists", artists: [fakeArtist("a1")] },
      { kind: "rotation", albums: [fakeAlbum("r1"), fakeAlbum("r2")] },
      {
        kind: "added",
        albums: [fakeAlbum("n1"), fakeAlbum("n2"), fakeAlbum("n3"), fakeAlbum("n4")],
      },
      {
        kind: "neverPlayed",
        albums: [fakeAlbum("u1"), fakeAlbum("u2"), fakeAlbum("u3"), fakeAlbum("u4")],
      },
    ];

    expect(orderHomeShelves(shelves).map((shelf) => shelf.kind)).toEqual([
      "added",
      "neverPlayed",
      "topArtists",
      "rotation",
    ]);
  });

  it("picks the first shelf artwork URL and resolves cover URL lists", () => {
    const shelves: ReadonlyArray<HomeShelf> = [{ kind: "onRepeat", songs: [fakeSong("Hoist")] }];

    expect(firstShelfArtUrl("https://lar.test", shelves, 512)).toContain("/art/prisma");
    expect(firstShelfArtUrl("https://lar.test", [], 512)).toBeUndefined();

    const urls = resolveArtUrls("https://lar.test", ["/art/a", null, "/art/b", undefined], 512);

    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/art/a");
    expect(urls[1]).toContain("/art/b");
  });

  it("lays up to six songs into three reading-order columns", () => {
    const columns = songGridColumns(["a", "b", "c", "d", "e", "f", "g"], 3, 2);

    expect(columns).toEqual([
      [
        { item: "a", index: 0 },
        { item: "d", index: 3 },
      ],
      [
        { item: "b", index: 1 },
        { item: "e", index: 4 },
      ],
      [
        { item: "c", index: 2 },
        { item: "f", index: 5 },
      ],
    ]);

    expect(songGridColumns(["a", "b"], 3, 2)).toEqual([
      [{ item: "a", index: 0 }],
      [{ item: "b", index: 1 }],
      [],
    ]);
  });

  it("fades lyric line opacity with distance while keeping on-screen lines readable", () => {
    expect(lyricLineOpacity(1, false)).toBeGreaterThan(lyricLineOpacity(2, false));
    expect(lyricLineOpacity(2, false)).toBeGreaterThan(lyricLineOpacity(5, false));
    expect(lyricLineOpacity(1, false)).toBeGreaterThan(lyricLineOpacity(1, true));
    expect(lyricLineOpacity(3, false)).toBeGreaterThanOrEqual(0.28);
    expect(lyricLineOpacity(2, true)).toBeGreaterThanOrEqual(0.28);
    expect([3, 4, 5, 20].map((lines) => lyricLineOpacity(-lines, true))).toEqual([0, 0, 0, 0]);
    expect(lyricLineOpacity(20, false)).toBeGreaterThan(0);
    // Before the first line, and once a line has been sung, nothing is lit.
    expect(lyricLineOpacity(0, false)).toBe(lyricLineOpacity(1, false));
    expect(lyricLineOpacity(0, true)).toBe(lyricLineOpacity(1, true));

    expect(splitPlainLyrics("a\nb\nc\nd\ne\n\nf\ng")).toEqual(["a\nb\nc\nd", "e", "f\ng"]);
    expect(splitPlainLyrics("   ")).toEqual([]);
  });

  it("cycles audio quality and hides matching album artists on tracks", () => {
    expect(nextStreamQuality("lossless")).toBe("high");
    expect(nextStreamQuality("high")).toBe("data-saver");
    expect(nextStreamQuality("data-saver")).toBe("lossless");

    expect(trackArtistSubtitle("Andy G. Cohen", "Andy G. Cohen")).toBeUndefined();
    expect(trackArtistSubtitle("Andy G. Cohen feat. Guest", "Andy G. Cohen")).toBe(
      "Andy G. Cohen feat. Guest",
    );
    expect(trackArtistSubtitle("Andy G. Cohen", undefined)).toBe("Andy G. Cohen");
  });

  it("matches same artwork across resize parameters and fits whole rows", () => {
    expect(sameArtUrl("https://lar.test/art/a?size=256", "https://lar.test/art/a?size=1024")).toBe(
      true,
    );
    expect(sameArtUrl("https://lar.test/art/a?size=256", "https://lar.test/art/b?size=256")).toBe(
      false,
    );
    expect(sameArtUrl(null, "https://lar.test/art/a?size=256")).toBe(false);

    expect(fitWholeRows(660, 89)).toEqual({ count: 7, height: 623 });
    expect(fitWholeRows(0, 89)).toEqual({ count: 0, height: 0 });
    expect(fitWholeShelves(825, [404, 372, 404])).toBe(776);
    expect(fitWholeShelves(825, [404, 404])).toBe(808);
    expect(fitWholeShelves(825, [900])).toBe(825);
    expect(songArtistAlbum("Doc & Lena Selyanina", "Vienna Blue")).toBe(
      "Doc & Lena Selyanina · Vienna Blue",
    );
    expect(songArtistAlbum("Andy G. Cohen", "")).toBe("Andy G. Cohen");
    expect(songArtistAlbum("", "")).toBeUndefined();
  });
});
