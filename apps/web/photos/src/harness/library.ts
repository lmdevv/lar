/** A made-up photo collection of any size, the same each time, whose months are made when asked for. */
import type { MonthBucket, PictureFile, Tile, TileState } from "@lar-media/photos-core/tile";

import type { Picture } from "./pictures";

const NEWEST = Date.UTC(2026, 11, 1);

const DAY_MS = 86_400_000;

const DAYS = 28;

const VIDEO_SHARE = 0.08;

const FAVORITE_SHARE = 0.05;

const LIVE_SHARE = 0.3;

const PROCESSING_SHARE = 0.006;

const FAILED_SHARE = 0.003;

const LONGEST_VIDEO_MS = 200_000;

const LAST_TIE = 9_999_999;

/** Numbers from 0 to 1 that look random and are the same for the same seed (mulberry32). */
const numbersFrom = (seed: number): (() => number) => {
  let state = seed;

  return () => {
    state = (state + 0x6d_2b_79_f5) | 0;

    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

const monthBefore = (months: number): Date => {
  const newest = new Date(NEWEST);

  return new Date(Date.UTC(newest.getUTCFullYear(), newest.getUTCMonth() - months, 1));
};

/** Splits `count` photos over `months` months: some busy, some nearly empty. */
const splitMonths = (count: number, months: number): ReadonlyArray<MonthBucket> => {
  const next = numbersFrom(count);
  const weights = Array.from({ length: months }, () => 0.02 + next() ** 3);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let weighed = 0;
  let placed = 0;

  return weights.flatMap((weight, index) => {
    weighed += weight;

    const upTo = index === months - 1 ? count : Math.round((weighed / total) * count);
    const here = upTo - placed;

    placed = upTo;

    return here === 0 ? [] : [{ month: monthBefore(index).toISOString().slice(0, 7), count: here }];
  });
};

const stateFrom = (chance: number): TileState => {
  if (chance < PROCESSING_SHARE) return "processing";

  return chance < PROCESSING_SHARE + FAILED_SHARE ? "failed" : "ready";
};

/** The collection. */
export interface Library {
  readonly months: ReadonlyArray<MonthBucket>;
  /** Up to `limit` tiles of a month from the one at `from`, newest first. */
  readonly page: (month: string, from: number, limit: number) => ReadonlyArray<Tile>;
}

/** A file whose seal is the data address it loads from, which the harness reads back. */
const fileAt = (photoId: string, address: string): PictureFile => ({
  photoId,
  version: "1",
  rendition: "thumb",
  seal: address,
});

/** Makes a collection of `count` photos over at most `span` months from the drawn pictures. */
export const makeLibrary = (
  count: number,
  span: number,
  pictures: ReadonlyArray<Picture>,
): Library => {
  const months = splitMonths(count, span);
  const counts = new Map(months.map((bucket) => [bucket.month, bucket.count]));
  const times = new Map<string, ReadonlyArray<number>>();

  const timesOf = (month: string): ReadonlyArray<number> => {
    const known = times.get(month);

    if (known !== undefined) return known;

    const start = Date.parse(`${month}-01T00:00:00Z`);
    const next = numbersFrom(start / DAY_MS);

    const made = Array.from({ length: counts.get(month) ?? 0 }, () =>
      // Squared, so some days hold many photos and some only a few.
      Math.floor(start + (Math.floor(next() ** 2 * DAYS) + 0.3 + next() * 0.6) * DAY_MS),
    ).toSorted((one, other) => other - one);

    times.set(month, made);

    return made;
  };

  const makeTile = (month: string, index: number, takenAt: number): Tile => {
    const next = numbersFrom(takenAt / 1000 + index);
    const picture = pictures[Math.floor(next() ** 1.7 * pictures.length)];
    const id = `${month}-${index}`;
    const state = stateFrom(next());
    const video = next() < VIDEO_SHARE;

    return {
      id,
      takenAt,
      // The month's photos are made in order, so among those of one time the first has the greatest.
      tie: String(LAST_TIE - index),
      kind: video ? "video" : "photo",
      inVault: true,
      lent: false,
      goesAt: null,
      width: state === "failed" ? 0 : (picture?.width ?? 0),
      height: state === "failed" ? 0 : (picture?.height ?? 0),
      durationMs: video ? Math.round(next() * LONGEST_VIDEO_MS) : null,
      blur: state === "ready" ? (picture?.blur ?? null) : null,
      favorite: next() < FAVORITE_SHARE,
      state,
      // The id after the picture's own bytes makes each file its own; decoders stop before it.
      thumb:
        state === "ready" && picture !== undefined
          ? fileAt(id, `${picture.address}${btoa(id)}`)
          : null,
      preview: null,
      live: !video && next() < LIVE_SHARE,
    };
  };

  return {
    months,
    page: (month, from, limit) =>
      timesOf(month)
        .slice(from, from + limit)
        .map((takenAt, offset) => makeTile(month, from + offset, takenAt)),
  };
};
