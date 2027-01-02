import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  artistSidecarKey,
  isArtistFolderArt,
  resolveArtistFolderSidecars,
  storedArtistKey,
  storedArtistSidecarKey,
  type ArtistFolderTrack,
} from "./artist-folder-art.ts";

const art = (relativePath: string, size = 100, mtimeMs = 1000.5) => ({
  relativePath,
  size,
  mtimeMs,
});

const track = (
  relativePath: string,
  primaryArtist: string,
  albumArtists?: ReadonlyArray<string>,
): ArtistFolderTrack =>
  albumArtists === undefined
    ? { relativePath, primaryArtist }
    : { relativePath, primaryArtist, albumArtists };

describe("isArtistFolderArt", () => {
  it("accepts portrait and banner filenames in JPEG, PNG, or WebP and rejects everything else", () => {
    for (const name of [
      "artist.jpg",
      "Artist.JPEG",
      "portrait.png",
      "PORTRAIT.webp",
      "banner.jpg",
      "Backdrop.PNG",
      "FANART.webp",
    ]) {
      expect(isArtistFolderArt(name)).toBe(true);
    }

    for (const name of [
      "cover.jpg",
      "folder.png",
      "front.webp",
      "artist.gif",
      "banner.svg",
      "my artist.jpg",
      "artist.jpg.bak",
      "banner.flac",
    ]) {
      expect(isArtistFolderArt(name)).toBe(false);
    }
  });
});

describe("artistSidecarKey and key bounds", () => {
  it("formats relativePath:size:wholeMtime and bounds long keys deterministically", () => {
    expect(artistSidecarKey(art("Daft Punk/artist.jpg", 2048, 1700000000.9))).toBe(
      "Daft Punk/artist.jpg:2048:1700000000",
    );

    const longKey = `${"a".repeat(400)}/artist.jpg:10:20`;

    expect(storedArtistSidecarKey("short:1:2")).toBe("short:1:2");
    expect(storedArtistSidecarKey(longKey).length).toBeLessThanOrEqual(384);
    expect(storedArtistSidecarKey(longKey)).not.toBe(storedArtistSidecarKey(`${longKey}x`));
    expect(storedArtistKey("  Pink Floyd  ")).toBe("pink floyd");
  });
});

describe("resolveArtistFolderSidecars", () => {
  it("attaches portrait and cover from Artist/Album/track, Artist/Album/Disc 1/track, and matching Artist/track layouts", () => {
    const tracks = [
      track("Pink Floyd/The Wall/01 In the Flesh.flac", "Pink Floyd"),
      track("Pink Floyd/The Wall/Disc 1/02 The Thin Ice.flac", "Pink Floyd"),
      track("Daft Punk/01 Da Funk.flac", "Daft Punk"),
    ];

    const files = [
      art("Pink Floyd/artist.jpg"),
      art("Pink Floyd/banner.png"),
      art("Daft Punk/portrait.webp"),
      art("Daft Punk/fanart.jpg"),
    ];

    const resolved = resolveArtistFolderSidecars(tracks, files);

    expect(resolved.get("pink floyd")?.portrait?.relativePath).toBe("Pink Floyd/artist.jpg");
    expect(resolved.get("pink floyd")?.cover?.relativePath).toBe("Pink Floyd/banner.png");
    expect(resolved.get("daft punk")?.portrait?.relativePath).toBe("Daft Punk/portrait.webp");
    expect(resolved.get("daft punk")?.cover?.relativePath).toBe("Daft Punk/fanart.jpg");
  });

  it("gives a folder of shared albums to the album artist it is named after", () => {
    const shared = track("Mora/Donde Quiera/01 Intro.flac", "Mora & Jhayco", ["Mora", "Jhayco"]);
    const joint = track("Mora & Jhayco/Donde Quiera/01 Intro.flac", "Mora & Jhayco");

    const files = [art("Mora/artist.jpg"), art("Mora & Jhayco/artist.jpg")];

    expect([...resolveArtistFolderSidecars([shared, joint], files).keys()]).toEqual([
      "mora",
      "mora & jhayco",
    ]);
    // Listed separately, the two are never credited as one artist.
    const listed = track("Mora & Jhayco/Donde Quiera/01.flac", "Mora & Jhayco", ["Mora", "Jhayco"]);

    expect(resolveArtistFolderSidecars([listed], [art("Mora & Jhayco/artist.jpg")]).size).toBe(0);
  });

  it("keeps an artist whose name holds a separator when a song credits a guest", () => {
    for (const artist of ["Tyler, The Creator", "Simon & Garfunkel", "Mora"]) {
      const solo = track(`${artist}/Solo/01.flac`, artist);
      const guest = track(`${artist}/Guest/01.flac`, `${artist} feat. Kali Uchis`);

      const shared = track(`${artist}/Shared/01.flac`, `${artist} & Kali Uchis`, [
        artist,
        "Kali Uchis",
      ]);

      const found = resolveArtistFolderSidecars(
        [solo, guest, shared],
        [art(`${artist}/artist.jpg`)],
      );

      expect([...found.keys()]).toEqual([artist.toLowerCase()]);
    }
  });

  it("enforces artist > portrait and banner > backdrop > fanart precedence regardless of file order", async () => {
    const portraitNames = ["artist.jpg", "portrait.png"];
    const coverNames = ["banner.webp", "backdrop.jpg", "fanart.png"];
    const tracks = [track("Boards of Canada/Geogaddi/01 Ready Lets Go.flac", "Boards of Canada")];

    await fc.assert(
      fc.property(
        fc.shuffledSubarray(portraitNames, { minLength: 1 }),
        fc.shuffledSubarray(coverNames, { minLength: 1 }),
        (portraits, covers) => {
          const files = [...portraits, ...covers].map((name) => art(`Boards of Canada/${name}`));
          const resolved = resolveArtistFolderSidecars(tracks, files).get("boards of canada");

          expect(resolved?.portrait?.relativePath).toBe(
            `Boards of Canada/${portraitNames.find((name) => portraits.includes(name)) ?? ""}`,
          );
          expect(resolved?.cover?.relativePath).toBe(
            `Boards of Canada/${coverNames.find((name) => covers.includes(name)) ?? ""}`,
          );
        },
      ),
    );
  });

  it("rejects library root sidecars and generic compilation or disc folders", () => {
    const tracks = [
      track("01 Loose.flac", "Solo Artist"),
      track("Various Artists/Hits/01 Track.flac", "Artist One"),
      track("VA/Mix/01 Track.flac", "Artist Two"),
      track("Compilations/Summer/01 Track.flac", "Artist Three"),
      track("Soundtracks/OST/01 Track.flac", "Artist Four"),
      track("OST/Movie/01 Track.flac", "Artist Five"),
      track("Misc/01 Track.flac", "Artist Six"),
      track("Solo Artist/Album/CD 1/01 Track.flac", "Solo Artist"),
      track("Solo Artist/Album/Disc 2/02 Track.flac", "Solo Artist"),
    ];

    const files = [
      art("artist.jpg"),
      art("banner.jpg"),
      art("Various Artists/artist.jpg"),
      art("VA/banner.jpg"),
      art("Compilations/artist.jpg"),
      art("Soundtracks/banner.jpg"),
      art("OST/artist.jpg"),
      art("Misc/artist.jpg"),
      art("Solo Artist/Album/CD 1/artist.jpg"),
      art("Solo Artist/Album/Disc 2/banner.jpg"),
    ];

    const resolved = resolveArtistFolderSidecars(tracks, files);

    expect(resolved.size).toBe(0);
  });

  it("rejects sidecars in multi-artist parent or genre folders", () => {
    const tracks = [
      track("Rock/Pink Floyd/Animals/01 Dogs.flac", "Pink Floyd"),
      track("Rock/Led Zeppelin/IV/01 Black Dog.flac", "Led Zeppelin"),
    ];

    const files = [
      art("Rock/banner.jpg"),
      art("Rock/artist.jpg"),
      art("Rock/Pink Floyd/artist.jpg"),
    ];

    const resolved = resolveArtistFolderSidecars(tracks, files);

    expect(resolved.get("pink floyd")?.portrait?.relativePath).toBe("Rock/Pink Floyd/artist.jpg");
    expect(resolved.get("pink floyd")?.cover).toBeUndefined();
    expect(resolved.get("led zeppelin")).toBeUndefined();
  });

  it("rejects sidecars in album folders whose direct tracks do not match the folder name", () => {
    const tracks = [
      track("Pink Floyd/The Wall/01 In the Flesh.flac", "Pink Floyd"),
      track("Pink Floyd/Dark Side/CD1/01 Speak to Me.flac", "Pink Floyd"),
    ];

    const files = [art("Pink Floyd/The Wall/artist.jpg"), art("Pink Floyd/Dark Side/banner.jpg")];

    const resolved = resolveArtistFolderSidecars(tracks, files);

    expect(resolved.size).toBe(0);
  });

  it("allows collaboration tracks inside a folder named for the primary credited artist", () => {
    const tracks = [
      track("Daft Punk/RAM/01 Give Life Back to Music.flac", "Daft Punk"),
      track("Daft Punk/RAM/08 Get Lucky.flac", "Daft Punk feat. Pharrell Williams"),
      track(
        "Daft Punk/RAM/06 Lose Yourself to Dance.flac",
        "Daft Punk, Pharrell Williams & Nile Rodgers",
        ["Daft Punk", "Pharrell Williams", "Nile Rodgers"],
      ),
    ];

    const files = [art("Daft Punk/artist.jpg"), art("Daft Punk/banner.jpg")];
    const resolved = resolveArtistFolderSidecars(tracks, files);

    expect(resolved.get("daft punk")?.portrait?.relativePath).toBe("Daft Punk/artist.jpg");
    expect(resolved.get("daft punk")?.cover?.relativePath).toBe("Daft Punk/banner.jpg");
    expect(resolved.size).toBe(1);
  });

  it("prefers a folder whose basename matches the artist when multiple folders hold the same artist", () => {
    const tracks = [
      track("AAA Archive/Album One/01 Song.flac", "Radiohead"),
      track("Radiohead/OK Computer/01 Airbag.flac", "Radiohead"),
    ];

    const files = [art("AAA Archive/artist.jpg"), art("Radiohead/portrait.png")];
    const resolved = resolveArtistFolderSidecars(tracks, files);

    expect(resolved.get("radiohead")?.portrait?.relativePath).toBe("Radiohead/portrait.png");
  });
});
