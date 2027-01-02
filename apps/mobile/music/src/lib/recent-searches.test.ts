import { describe, expect, it } from "vitest";

import {
  MAX_STORED_BYTES,
  decodeRecents,
  encodeRecents,
  recentAlbum,
  recentArtist,
  recentKey,
  recentTrack,
  rememberRecent,
} from "./recent-searches";
import { asArtistId } from "@lar-media/music-core/models";
import { albumOf, artistOf, trackOf } from "@lar-media/music-core/test-fixtures";

const long = (index: number) =>
  recentTrack(trackOf(`${"Long title ".repeat(12)}${String(index)}`, "Somebody", "x".repeat(80)));

/** An image URL as long as the core's, whose ticket is most of it. */
const ticketed = (name: string) => `/music/art/${name}?ticket=${"x".repeat(250)}`;

describe("rememberRecent", () => {
  it("puts the newest first and lists a result once", () => {
    const angel = recentTrack(trackOf("Angel"));
    const mezzanine = recentAlbum(albumOf("Mezzanine"));

    const recents = rememberRecent(rememberRecent(rememberRecent([], angel), mezzanine), angel);

    expect(recents.map(recentKey)).toEqual([recentKey(angel), recentKey(mezzanine)]);
  });

  it("keeps at most eight", () => {
    const recents = Array.from({ length: 12 }, (_, index) =>
      recentArtist(artistOf(`Artist ${String(index)}`)),
    ).reduce(rememberRecent, []);

    expect(recents).toHaveLength(8);
    expect(recents[0]).toMatchObject({ name: "Artist 11" });
  });

  it("drops the oldest entries rather than outgrow a keychain value", () => {
    const recents = Array.from({ length: 8 }, (_, index) => long(index)).reduce(rememberRecent, []);

    expect(new TextEncoder().encode(encodeRecents(recents)).length).toBeLessThanOrEqual(
      MAX_STORED_BYTES,
    );
    expect(recents.length).toBeLessThan(8);
    expect(recents.map(recentKey)[0]).toBe(recentKey(long(7)));
  });
});

describe("decodeRecents", () => {
  it("round-trips the stored list and forgets one that no longer parses", () => {
    const recents = [recentTrack(trackOf("Roads", "Portishead")), recentArtist(artistOf("Air"))];

    expect(decodeRecents(encodeRecents(recents))).toEqual(recents);
    expect(decodeRecents(null)).toEqual([]);
    expect(decodeRecents('[{"kind":"playlist"}]')).toEqual([]);
  });

  it("keeps a song's credits, and reads a song stored before it had them", () => {
    const mora = asArtistId("ar-Mora");
    const sech = asArtistId("ar-Sech");

    const song = recentTrack({
      ...trackOf("Volando", "Mora"),
      artistId: mora,
      credits: [
        { artistId: mora, name: "Mora" },
        { artistId: sech, name: "Sech" },
      ],
    });

    expect(decodeRecents(encodeRecents([song]))).toEqual([song]);

    const stored = JSON.stringify([
      {
        kind: "track",
        id: "t-Angel",
        title: "Angel",
        artist: "Massive Attack",
        artistId: "ar-Massive Attack",
        album: "Mezzanine",
        albumId: "al-Mezzanine",
        artUrl: null,
        liked: false,
      },
    ]);

    const [older] = decodeRecents(stored);

    expect(older).toMatchObject({ kind: "track", artist: "Massive Attack" });
    expect(older).not.toHaveProperty("credits");
  });

  it("keeps an artist's portrait in place of the album art, and the album art without one", () => {
    const album = "/music/art/ok-computer";
    const radiohead = { ...artistOf("Radiohead", 9), artUrl: album };
    const portraitUrl = "/music/art/radiohead-portrait";
    const coverUrl = "/music/art/radiohead-banner";
    const drawn = recentArtist({ ...radiohead, portraitUrl, coverUrl });
    const plain = recentArtist({ ...radiohead, portraitUrl: null, coverUrl });

    expect(drawn).toMatchObject({ name: "Radiohead", albumCount: 9, artUrl: null, portraitUrl });
    expect(plain).toMatchObject({ name: "Radiohead", albumCount: 9, artUrl: album });
    expect(plain).not.toHaveProperty("portraitUrl");
    expect(decodeRecents(encodeRecents([drawn, plain]))).toEqual([drawn, plain]);
  });

  it("keeps as many artists with a portrait and a banner as artists with only album art", () => {
    const plain = Array.from({ length: 8 }, (_, index) => ({
      ...artistOf(`Artist ${String(index)}`),
      artUrl: ticketed("cover"),
    }));

    const dedicated = plain.map((artist) => ({
      ...artist,
      portraitUrl: ticketed("image"),
      coverUrl: ticketed("image"),
    }));

    const kept = plain.map(recentArtist).reduce(rememberRecent, []).length;

    expect(kept).toBeLessThan(8);
    expect(dedicated.map(recentArtist).reduce(rememberRecent, [])).toHaveLength(kept);
  });
});
