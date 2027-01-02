import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { MUSIC_BOUNDS } from "../../convex/music/fit";
import { albumMix, keyedTarget, mixKey } from "../../convex/music/mixes";

/** A decade key as `music.library.mix` takes it: four digits. */
const DECADE_KEY = /^\d{4}$/u;

/** Album years: whole years around the four-digit range, any double, and negative zero. */
const years = fc.oneof(
  fc.integer({ min: -20_000, max: 20_000 }),
  fc.double(),
  fc.constantFrom(-0, 0, -0.5, 9999.5, Number.NaN, Number.POSITIVE_INFINITY, 1e21),
);

/** The decade `keyedTarget` reads from `key`, which must name one. */
const decadeFrom = (key: string): number => {
  const target = keyedTarget("decade", key);

  if (target?.kind !== "decade") throw new Error(`${key} names no decade`);

  return target.from;
};

describe("mix targets", () => {
  it("counts an album toward the decade its key opens, for every year", async () => {
    await fc.assert(
      fc.property(years, (year) => {
        const target = albumMix("decade", { genre: null, year });

        if (target?.kind !== "decade") {
          expect(target).toBeNull();
          expect(Number.isFinite(year) && year >= 0 && year < 10_000).toBe(false);

          return;
        }

        const key = mixKey(target);

        expect(key).toMatch(DECADE_KEY);
        expect(Object.is(decadeFrom(key), target.from)).toBe(true);
        expect(mixKey({ kind: "decade", from: decadeFrom(key) })).toBe(key);
        expect(Object.is(target.from, Math.floor(year / 10) * 10 + 0)).toBe(true);
      }),
    );

    const zero = albumMix("decade", { genre: null, year: -0 });

    expect(zero).toEqual({ kind: "decade", from: 0 });
    expect(zero?.kind === "decade" && Object.is(zero.from, 0)).toBe(true);
    expect(albumMix("decade", { genre: null, year: 999 })).toEqual({ kind: "decade", from: 990 });
    expect(mixKey({ kind: "decade", from: 990 })).toBe("0990");
    expect(albumMix("decade", { genre: "Rock", year: null })).toBeNull();
  });

  it("reads back every four-digit decade key it names, and no other key", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.stringMatching(DECADE_KEY), fc.string({ maxLength: 6 })), (key) => {
        const target = keyedTarget("decade", key);

        expect(target === null).toBe(!DECADE_KEY.test(key) || Number(key) % 10 !== 0);

        if (target !== null) expect(mixKey(target)).toBe(key);
      }),
    );

    expect(
      ["990", "-010", "1995", "10000", " 1990", "1e30"].map((key) => keyedTarget("decade", key)),
    ).toEqual([null, null, null, null, null, null]);
  });

  it("counts an album toward its genre's mix, unless the tag is blank or too long", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: MUSIC_BOUNDS.label + 4 }), (genre) => {
        const target = albumMix("genre", { genre, year: null });

        expect(target === null).toBe(
          genre.trim().length === 0 || genre.length > MUSIC_BOUNDS.label,
        );

        if (target === null) return;

        expect(target).toEqual({ kind: "genre", genre });
        expect(keyedTarget("genre", mixKey(target))).toEqual(target);
        expect(mixKey(target)).toBe(genre);
      }),
    );

    expect([albumMix("genre", { genre: "", year: 1990 }), keyedTarget("genre", " \t ")]).toEqual([
      null,
      null,
    ]);
    expect(albumMix("genre", { genre: null, year: 1990 })).toBeNull();
    expect(keyedTarget("genre", " Rock")).toEqual({ kind: "genre", genre: " Rock" });
  });
});
