import { describe, expect, it } from "vitest";

import {
  isExactArtistNameMatch,
  normalizeCatalogTitle,
  pickDisambiguatedCandidate,
} from "./matching.ts";

describe("normalizeCatalogTitle", () => {
  it("strips edition and featured suffixes, folds accents, and collapses punctuation", () => {
    expect(normalizeCatalogTitle("Random Access Memories (10th Anniversary Edition)")).toBe(
      "random access memories",
    );
    expect(normalizeCatalogTitle("Abbey Road (Remastered 2009) [Deluxe]")).toBe("abbey road");
    expect(normalizeCatalogTitle("Get Lucky (feat. Pharrell Williams) [Explicit]")).toBe(
      "get lucky",
    );
    expect(normalizeCatalogTitle("Café del Mar — Vol. 1 (Bonus Track)")).toBe("cafe del mar vol 1");
    expect(normalizeCatalogTitle("(Deluxe)")).toBe("deluxe");
  });
});

describe("isExactArtistNameMatch", () => {
  it("matches normalized names including leading The equivalence and rejects placeholders", () => {
    expect(isExactArtistNameMatch("Björk", "Bjork")).toBe(true);
    expect(isExactArtistNameMatch("The Cure", "Cure")).toBe(true);
    expect(isExactArtistNameMatch("Daft Punk", "Daft Punk Tribute")).toBe(false);
    expect(isExactArtistNameMatch("Various Artists", "Various Artists")).toBe(false);
    expect(isExactArtistNameMatch("Unknown Artist", "Unknown Artist")).toBe(false);
  });
});

describe("pickDisambiguatedCandidate", () => {
  it("picks the candidate corroborated by album and track overlap over same-name collisions", () => {
    const library = {
      artistName: "Phoenix",
      albums: ["Wolfgang Amadeus Phoenix (Deluxe Edition)", "Bankrupt!"],
      tracks: ["1901", "Lisztomania (Explicit)"],
    };

    const frenchBand = {
      id: "french",
      name: "Phoenix",
      albums: ["Wolfgang Amadeus Phoenix", "Ti Amo"],
      tracks: ["1901", "If I Ever Feel Better"],
    };

    const otherBand = {
      id: "other",
      name: "Phoenix",
      albums: ["Rising From Ashes"],
      tracks: ["Fireball"],
    };

    expect(pickDisambiguatedCandidate(library, [otherBand, frenchBand])?.id).toBe("french");
  });

  it("rejects uncorroborated name-only matches when the library has real titles", () => {
    const library = {
      artistName: "Nirvana",
      albums: ["Nevermind"],
      tracks: ["Smells Like Teen Spirit"],
    };

    const sixtiesBand = {
      id: "uk-1967",
      name: "Nirvana",
      albums: ["The Story of Simon Simopath"],
      tracks: ["Pentecost Hotel"],
    };

    expect(pickDisambiguatedCandidate(library, [sixtiesBand])).toBeNull();
  });

  it("ignores Unknown Album when scoring and rejects ambiguous top-score ties", () => {
    const library = {
      artistName: "Echo",
      albums: ["Unknown Album", "Signals"],
      tracks: ["Pulse"],
    };

    const first = { id: "a", name: "Echo", albums: ["Unknown Album", "Signals"], tracks: [] };
    const second = { id: "b", name: "Echo", albums: ["Signals"], tracks: [] };

    expect(pickDisambiguatedCandidate(library, [first, second])).toBeNull();
  });

  it("accepts a single unambiguous exact-name match only when the library has no catalog titles", () => {
    const emptyLibrary = {
      artistName: "Boards of Canada",
      albums: ["Unknown Album"],
      tracks: [],
    };

    const first = { id: "one", name: "Boards of Canada", albums: [], tracks: [] };
    const second = { id: "two", name: "Boards of Canada", albums: [], tracks: [] };

    expect(pickDisambiguatedCandidate(emptyLibrary, [first])?.id).toBe("one");
    expect(pickDisambiguatedCandidate(emptyLibrary, [first, second])).toBeNull();
  });
});
