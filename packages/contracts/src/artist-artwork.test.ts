import { describe, expect, it } from "vitest";

import {
  artistLookupKeyOf,
  artistMonogram,
  canLookUpArtist,
  normalizeArtistLookupName,
  resolveArtistAvatar,
  resolveArtistHero,
  withoutFailed,
} from "./artist-artwork";

describe("artistMonogram", () => {
  it("strips leading 'The ' case-insensitively when another word follows", () => {
    expect(artistMonogram("The Marías")).toBe("M");
    expect(artistMonogram("the beatles")).toBe("B");
    expect(artistMonogram("THE ROLLING STONES")).toBe("RS");
    expect(artistMonogram("The")).toBe("T");
    expect(artistMonogram("the")).toBe("T");
    expect(artistMonogram("The The")).toBe("T");
  });

  it("extracts 1 to 2 uppercase initials for multi-word and single-word names", () => {
    expect(artistMonogram("Bad Bunny")).toBe("BB");
    expect(artistMonogram("Red Hot Chili Peppers")).toBe("RH");
    expect(artistMonogram("Sade")).toBe("S");
    expect(artistMonogram("50 Cent")).toBe("5C");
  });

  it("handles accents, Unicode graphemes, and punctuation gracefully", () => {
    expect(artistMonogram("Édith Piaf")).toBe("ÉP");
    expect(artistMonogram("E\u0301dith Piaf")).toBe("ÉP");
    expect(artistMonogram("Björk")).toBe("B");
    expect(artistMonogram("(G)I-DLE")).toBe("G");
    expect(artistMonogram("$uicideboy$")).toBe("U");
    expect(artistMonogram("...And You Will Know Us")).toBe("AY");
    expect(artistMonogram("Simon & Garfunkel")).toBe("SG");
    expect(artistMonogram("!!!")).toBe("!");
    expect(artistMonogram("   ")).toBe("?");
    expect(artistMonogram("N\u0308urnberg")).toBe("N\u0308");
  });
});

describe("resolveArtistAvatar", () => {
  it("prefers dedicated portrait with face-safe positioning over album art and monogram", () => {
    expect(
      resolveArtistAvatar({
        id: "artist_1",
        name: "Bad Bunny",
        artUrl: "/music/art/album",
        portraitUrl: "/music/art/portrait",
      }),
    ).toEqual({ kind: "portrait", url: "/music/art/portrait" });
  });

  it("falls back to album art with center positioning when portrait is missing", () => {
    expect(
      resolveArtistAvatar({
        id: "artist_1",
        name: "Bad Bunny",
        artUrl: "/music/art/album",
        portraitUrl: null,
      }),
    ).toEqual({ kind: "album", url: "/music/art/album" });

    expect(
      resolveArtistAvatar({
        id: "artist_1",
        name: "Bad Bunny",
        artUrl: "/music/art/album",
      }),
    ).toEqual({ kind: "album", url: "/music/art/album" });
  });

  it("falls back to monogram with initials and artist id seed when no artwork exists", () => {
    expect(
      resolveArtistAvatar({
        id: "artist_1",
        name: "The Marías",
        artUrl: null,
        portraitUrl: null,
      }),
    ).toEqual({ kind: "monogram", initials: "M" });
  });
});

describe("resolveArtistHero", () => {
  it("resolves banner, portrait, album, and none in order when preferring banner", () => {
    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: "/music/art/album",
          portraitUrl: "/music/art/portrait",
          coverUrl: "/music/art/banner",
        },
        "banner",
      ),
    ).toEqual({ kind: "banner", url: "/music/art/banner" });

    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: "/music/art/album",
          portraitUrl: "/music/art/portrait",
          coverUrl: null,
        },
        "banner",
      ),
    ).toEqual({ kind: "portrait", url: "/music/art/portrait" });

    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: "/music/art/album",
          portraitUrl: null,
          coverUrl: null,
        },
        "banner",
      ),
    ).toEqual({ kind: "album", url: "/music/art/album" });

    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: null,
          portraitUrl: null,
          coverUrl: null,
        },
        "banner",
      ),
    ).toEqual({ kind: "none" });
  });

  it("resolves portrait, banner, album, and none in order when preferring portrait", () => {
    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: "/music/art/album",
          portraitUrl: "/music/art/portrait",
          coverUrl: "/music/art/banner",
        },
        "portrait",
      ),
    ).toEqual({ kind: "portrait", url: "/music/art/portrait" });

    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: "/music/art/album",
          portraitUrl: null,
          coverUrl: "/music/art/banner",
        },
        "portrait",
      ),
    ).toEqual({ kind: "banner", url: "/music/art/banner" });

    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: "/music/art/album",
          portraitUrl: null,
          coverUrl: null,
        },
        "portrait",
      ),
    ).toEqual({ kind: "album", url: "/music/art/album" });

    expect(
      resolveArtistHero(
        {
          id: "artist_1",
          name: "Sade",
          artUrl: null,
          portraitUrl: null,
          coverUrl: null,
        },
        "portrait",
      ),
    ).toEqual({ kind: "none" });
  });
});

describe("artist lookup normalization and revision key", () => {
  it("rejects blank and generic placeholder artist names", () => {
    for (const placeholder of [
      "",
      "   ",
      "Unknown Artist",
      "unknown artist",
      "Various Artists",
      "VA",
      "Various",
      "Compilation",
      "Soundtrack",
    ]) {
      expect(canLookUpArtist(placeholder)).toBe(false);
    }

    expect(canLookUpArtist("The Marías")).toBe(true);
    expect(canLookUpArtist("Bad Bunny")).toBe(true);
  });

  it("normalizes accents, quotes, and whitespace identically", () => {
    expect(normalizeArtistLookupName("  The   Marías  ")).toBe("the marias");
    expect(normalizeArtistLookupName("Guns N’ Roses")).toBe("guns n' roses");
  });

  it("produces deterministic keys regardless of album/track ordering, casing, or duplicates", () => {
    const first = artistLookupKeyOf(
      "The Marías",
      ["Submarine", "CINEMA", "cinema"],
      ["No One Noticed", "Cariño", "carino"],
    );

    const second = artistLookupKeyOf(
      "the marias",
      ["cinema", "SUBMARINE"],
      ["Carino", "no one noticed"],
    );

    expect(first).toBe(second);
  });
});

describe("withoutFailed", () => {
  const artist = {
    id: "artist-1",
    name: "Bad Bunny",
    artUrl: "/music/art/album",
    portraitUrl: "/music/art/portrait",
    coverUrl: "/music/art/banner",
  };

  const heroAfter = (prefer: "banner" | "portrait", ...failed: ReadonlyArray<string>) =>
    resolveArtistHero(withoutFailed(artist, new Set(failed)), prefer);

  const avatarAfter = (...failed: ReadonlyArray<string>) =>
    resolveArtistAvatar(withoutFailed(artist, new Set(failed)));

  it("steps a banner-first hero from banner to portrait, album art, and none", () => {
    const { artUrl, portraitUrl, coverUrl } = artist;

    expect(heroAfter("banner")).toEqual({ kind: "banner", url: coverUrl });
    expect(heroAfter("banner", coverUrl)).toEqual({ kind: "portrait", url: portraitUrl });
    expect(heroAfter("banner", coverUrl, portraitUrl)).toEqual({ kind: "album", url: artUrl });
    expect(heroAfter("banner", coverUrl, portraitUrl, artUrl)).toEqual({ kind: "none" });
  });

  it("steps a portrait-first hero from portrait to banner, album art, and none", () => {
    const { artUrl, portraitUrl, coverUrl } = artist;

    expect(heroAfter("portrait")).toEqual({ kind: "portrait", url: portraitUrl });
    expect(heroAfter("portrait", portraitUrl)).toEqual({ kind: "banner", url: coverUrl });
    expect(heroAfter("portrait", portraitUrl, coverUrl)).toEqual({ kind: "album", url: artUrl });
    expect(heroAfter("portrait", portraitUrl, coverUrl, artUrl)).toEqual({ kind: "none" });
  });

  it("steps the avatar from the portrait to the album art and the monogram", () => {
    const { artUrl, portraitUrl } = artist;

    expect(avatarAfter()).toMatchObject({ kind: "portrait", url: portraitUrl });
    expect(avatarAfter(portraitUrl)).toMatchObject({ kind: "album", url: artUrl });
    expect(avatarAfter(portraitUrl, artUrl)).toMatchObject({ kind: "monogram", initials: "BB" });
  });

  it("tries a new portrait after the old one failed", () => {
    const replaced = { ...artist, portraitUrl: "/music/art/portrait-2" };

    expect(
      resolveArtistAvatar(withoutFailed(replaced, new Set([artist.portraitUrl]))),
    ).toMatchObject({ kind: "portrait", url: "/music/art/portrait-2" });
  });

  it("reads an artist without a portrait or banner as having none", () => {
    const plain = { id: "artist-2", name: "Air", artUrl: "/music/art/moon-safari" };

    expect(resolveArtistHero(withoutFailed(plain, new Set()), "banner")).toEqual({
      kind: "album",
      url: "/music/art/moon-safari",
    });
    expect(resolveArtistHero(withoutFailed(plain, new Set()), "portrait")).toEqual({
      kind: "album",
      url: "/music/art/moon-safari",
    });
  });
});
