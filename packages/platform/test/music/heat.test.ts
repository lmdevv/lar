import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  HALF_LIFE_MS,
  RANK_EPOCH_MS,
  addRanks,
  heatAt,
  playRank,
  rankAtHeat,
  rankOf,
} from "../../convex/music/heat";

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/** Play times from 1950 to 2150, whole milliseconds. */
const playedAt = fc.integer({
  min: RANK_EPOCH_MS - 76 * YEAR_MS,
  max: RANK_EPOCH_MS + 124 * YEAR_MS,
});

const plays = fc.array(playedAt, { minLength: 1, maxLength: 60 });

const atLeastOne = (times: ReadonlyArray<number>): readonly [number, ...ReadonlyArray<number>] => {
  const [first, ...rest] = times;

  if (first === undefined) throw new Error("no plays");

  return [first, ...rest];
};

describe("listening heat", () => {
  it("ranks the same plays the same whatever order they arrive in", () => {
    fc.assert(
      fc.property(
        plays.chain((times) =>
          fc.tuple(fc.constant(times), fc.shuffledSubarray(times, { minLength: times.length })),
        ),
        ([times, shuffled]) => {
          const rank = rankOf(atLeastOne(times));

          expect(rankOf(atLeastOne(shuffled))).toBeCloseTo(rank, 9);
        },
      ),
    );
  });

  it("adds two sets of plays as one, however they were split", () => {
    fc.assert(
      fc.property(plays, plays, (left, right) => {
        expect(addRanks(rankOf(atLeastOne(left)), rankOf(atLeastOne(right)))).toBeCloseTo(
          rankOf(atLeastOne([...left, ...right])),
          9,
        );
      }),
    );
  });

  it("reads one play as heat 1 when it is made, halved for every half-life since", () => {
    const at = RANK_EPOCH_MS + 3 * YEAR_MS;
    const rank = rankOf([at]);

    expect(heatAt(rank, at)).toBeCloseTo(1, 12);
    expect(heatAt(rank, at + HALF_LIFE_MS)).toBeCloseTo(0.5, 12);
    expect(heatAt(rank, at + 3 * HALF_LIFE_MS)).toBeCloseTo(0.125, 12);
  });

  it("reads plays made at once as their count, and orders rows by heat at any moment", () => {
    const at = RANK_EPOCH_MS - 2 * YEAR_MS;
    const four = rankOf([at, at, at, at]);
    const oneLater = rankOf([at + HALF_LIFE_MS]);

    expect(heatAt(four, at)).toBeCloseTo(4, 10);

    for (const now of [at + HALF_LIFE_MS, at + 10 * HALF_LIFE_MS, at + 40 * YEAR_MS]) {
      expect(heatAt(four, now) / heatAt(oneLater, now)).toBeCloseTo(2, 9);
      expect(four).toBeGreaterThan(oneLater);
    }
  });

  it("names the rank a row needs to be a given heat now", () => {
    fc.assert(
      fc.property(playedAt, fc.double({ min: 0.01, max: 1000, noNaN: true }), (now, heat) => {
        expect(heatAt(rankAtHeat(heat, now), now)).toBeCloseTo(heat, 6);
      }),
    );
  });

  it("stays finite and exact over centuries of daily plays", () => {
    const start = RANK_EPOCH_MS + 80 * YEAR_MS;
    const times = Array.from({ length: 365 * 50 }, (_, day) => start + day * 24 * 60 * 60 * 1000);
    const rank = rankOf(atLeastOne(times));
    const end = times.at(-1) ?? start;

    expect(Number.isFinite(rank)).toBe(true);
    // A play every day for long past one half-life settles near the geometric sum 1 / (1 − 2^(−1/30)).
    expect(heatAt(rank, end)).toBeCloseTo(1 / (1 - 2 ** (-1 / 30)), 6);
    expect(playRank(end)).toBeGreaterThan(1000);
  });
});
