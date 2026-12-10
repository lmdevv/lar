import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { homeShelves, localDay, mixId } from "./home-shelves";
import type { Mix, Personal } from "./models";
import { albumOf, artistOf, trackOf } from "./test-fixtures";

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
  onRepeat: [trackOf("Teardrop"), trackOf("Angel")],
  topArtists: [artistOf("Portishead")],
  forgotten: [trackOf("Unfinished Sympathy")],
  neverPlayed: [albumOf("100th Window")],
  mixes: [mix],
};

const titlesOf = (personal: Personal | undefined) =>
  homeShelves(home, personal).map((shelf) => shelf.title);

describe("homeShelves", () => {
  it("shows every shelf in Home's order once you have listened", () => {
    expect(titlesOf(listened)).toEqual([
      "Back in rotation",
      "On repeat",
      "Top artists",
      "Made for you",
      "Recently added",
      "Forgotten favorites",
      "Never played",
    ]);
  });

  it("fills Back in rotation with the albums you play most now", () => {
    expect(homeShelves(home, listened)[0]).toMatchObject({
      key: "rotation",
      albums: listened.quickPicks,
    });
  });

  it("fills Back in rotation with the albums played last while there are no picks", () => {
    for (const personal of [undefined, nothingPlayed]) {
      expect(homeShelves(home, personal)[0]).toMatchObject({
        key: "rotation",
        albums: home.recentlyPlayed,
      });
    }
  });

  it("shows only what Home's own answer gives before the shelves answer", () => {
    expect(titlesOf(undefined)).toEqual(["Back in rotation", "Recently added"]);
  });

  it("leaves out each shelf with nothing in it, so a new person sees Never played alone", () => {
    const fresh = { recentlyPlayed: [], recentlyAdded: [] };
    const neverPlayed = [albumOf("Mezzanine")];

    expect(homeShelves(fresh, { ...nothingPlayed, neverPlayed })).toEqual([
      { kind: "albums", key: "neverPlayed", title: "Never played", albums: neverPlayed },
    ]);
  });

  it("keeps the whole list of a song shelf, which its rows play from", () => {
    const onRepeat = Array.from({ length: 20 }, (_, index) => trackOf(`Song ${String(index)}`));

    expect(homeShelves(home, { ...nothingPlayed, onRepeat })[1]).toMatchObject({
      key: "onRepeat",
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
