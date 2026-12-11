import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { MUSIC_BOUNDS } from "../../convex/music/fit";
import { decadeTarget, genreTarget, mixKey } from "../../convex/music/mixes";

/** A decade key as `music.library.mix` takes it: four digits. */
const DECADE_KEY = /^\d{4}$/u;

describe("mix targets", () => {
  it("names a decade by four digits that name it back, for every first year from 0 to 9990", () => {
    fc.assert(
      fc.property(fc.integer({ min: -20_000, max: 20_000 }), (from) => {
        const target = decadeTarget(from);

        if (target === null) {
          expect(from < 0 || from > 9990 || from % 10 !== 0).toBe(true);

          return;
        }

        const key = mixKey(target);

        expect(key).toMatch(DECADE_KEY);
        expect(decadeTarget(Number(key))).toEqual(target);
      }),
    );

    expect(mixKey({ kind: "decade", from: 990 })).toBe("0990");
    expect(decadeTarget(990)).toEqual({ kind: "decade", from: 990 });
    expect(decadeTarget(0)).toEqual({ kind: "decade", from: 0 });
    expect([decadeTarget(-10), decadeTarget(10_000), decadeTarget(1995)]).toEqual([
      null,
      null,
      null,
    ]);
    expect([decadeTarget(Number.NaN), decadeTarget(Number.POSITIVE_INFINITY)]).toEqual([
      null,
      null,
    ]);
  });

  it("names a genre by its tag, unless the tag is blank or too long", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: MUSIC_BOUNDS.label + 4 }), (genre) => {
        const target = genreTarget(genre);

        expect(target === null).toBe(
          genre.trim().length === 0 || genre.length > MUSIC_BOUNDS.label,
        );

        if (target !== null) expect(genreTarget(mixKey(target))).toEqual(target);
      }),
    );

    expect([genreTarget(""), genreTarget(" \t ")]).toEqual([null, null]);
    expect(genreTarget(" Rock")).toEqual({ kind: "genre", genre: " Rock" });
  });
});
