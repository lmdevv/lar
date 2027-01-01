import { isValidTimingMap, retimed, timingPieceAt } from "@lar-media/contracts/timing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { conversation, filmParts, randomFrom } from "../testing/spoken-audio.ts";
import type { FilmPart } from "../testing/spoken-audio.ts";
import { Fit, fitLyrics, fitShortReference, fitSubtitles } from "./timing-fit.ts";
import type { Line } from "./timing-fit.ts";
import { activityOfLines, FRAME_MS, pickPrimaryAudioIndex } from "./vocal-activity.ts";

const films = await filmParts();

const fit = (activity: Float64Array, lines: ReadonlyArray<Line>): Promise<Fit> =>
  Effect.runPromise(fitSubtitles(activity, lines));

/**
 * The share of a film's lines brought back to within 200 ms of where they are, once `source` has
 * moved or dropped them and a fit has timed them again.
 */
const broughtBack = async (
  { activity, lines }: FilmPart,
  source: (ms: number) => number | undefined,
): Promise<number> => {
  const moved = lines.flatMap(({ startMs, endMs }) => {
    const start = source(startMs);
    const end = source(endMs);

    return start === undefined || end === undefined || start < 0
      ? []
      : [{ startMs: start, endMs: end, was: startMs }];
  });

  const found = await fit(activity, moved);

  if (!Fit.$is("Fitted")(found)) return 0;

  const near = moved.filter(
    ({ startMs, was }) =>
      Math.abs(retimed(timingPieceAt(found.map, startMs), startMs) - was) <= 200,
  );

  return near.length / moved.length;
};

describe("fitting subtitles to real films", { timeout: 60_000 }, () => {
  it("leaves subtitles that fit where they are", async () => {
    expect(await Promise.all(films.map((film) => broughtBack(film, (ms) => ms)))).toEqual([
      1, 1, 1,
    ]);
  });

  // Each break leaves some 60 lines on either side. A stretch of 30 may be too little to place.
  it.each([
    { name: "a late start", source: (ms: number) => ms + 47_300 },
    { name: "a missing prologue", source: (ms: number) => ms - 95_000 },
    { name: "a 25 fps speed-up", source: (ms: number) => (ms * 24) / 25 + 3000 },
    { name: "23.976 fps against 24", source: (ms: number) => ms * 1.001 - 4000 },
    {
      name: "an advertisement break",
      source: (ms: number) => (ms < 1_000_000 ? ms : ms + 62_000),
    },
    {
      name: "a scene the subtitles lack",
      source: (ms: number) => (ms < 1_000_000 ? ms : ms < 1_060_000 ? undefined : ms - 60_000),
    },
  ])("times them for $name", async ({ source }) => {
    const shares = await Promise.all(films.map((film) => broughtBack(film, source)));

    for (const [index, share] of shares.entries())
      expect(share, films[index]?.name).toBeGreaterThan(0.95);
  });

  it("proves nothing for another film's subtitles", async () => {
    const fits = await Promise.all(
      films.flatMap((film) =>
        films.filter((other) => other !== film).map(({ lines }) => fit(film.activity, lines)),
      ),
    );

    expect(fits.map(({ _tag }) => _tag)).toEqual(Array(6).fill("Unproven"));
  });

  it("proves nothing when a third of the film is another cut", async () => {
    const recuts = films.map((film) => {
      const random = randomFrom(film.lines.length);

      const recut = film.lines.map((line, index) => {
        if (index < film.lines.length * 0.66) return line;
        const startMs = 1_190_000 + random() * 600_000;

        return { startMs, endMs: startMs + line.endMs - line.startMs };
      });

      return fit(film.activity, recut);
    });

    expect((await Promise.all(recuts)).map(({ _tag }) => _tag)).toEqual(Array(3).fill("Unproven"));
  });

  it("gives way to other work while it searches", async () => {
    const [film] = films;
    let turns = 0;
    let searching = true;

    const count = () => {
      turns += 1;

      if (searching) setImmediate(count);
    };

    setImmediate(count);
    await fit(film?.activity ?? new Float64Array(), film?.lines ?? []);
    searching = false;

    expect(turns).toBeGreaterThan(50);
  });
});

describe("fitting subtitles to another track", { timeout: 60_000 }, () => {
  const spoken = conversation(1, 300);

  it("finds the timing of a track in another language", async () => {
    const random = randomFrom(2);

    // A translation: some lines merged or left out, each a little early or late.
    const translated = spoken
      .filter(() => random() > 0.15)
      .map(({ startMs, endMs }) => ({
        startMs: startMs - 8000 + random() * 300,
        endMs: endMs - 8000 + random() * 600,
      }));

    const found = await fit(activityOfLines(spoken, 2_400_000), translated);

    expect(found).toMatchObject({ _tag: "Fitted", map: [{ rate: 1 }] });

    if (Fit.$is("Fitted")(found))
      expect(Math.abs((found.map[0]?.offsetMs ?? 0) - 7850)).toBeLessThanOrEqual(200);
  });

  it("proves nothing for a track of another film, silence, or too few lines", async () => {
    const activity = activityOfLines(spoken, 2_400_000);

    const others = Array.from({ length: 5 }, (_, seed) =>
      fit(activity, conversation(seed + 10, 300)),
    );

    expect((await Promise.all(others)).map(({ _tag }) => _tag)).toEqual(Array(5).fill("Unproven"));
    expect(await fit(new Float64Array(100_000), spoken)).toMatchObject({ _tag: "Unproven" });
    expect(await fit(new Float64Array(0), spoken)).toMatchObject({ _tag: "Unproven" });
    expect(await fit(activity, spoken.slice(0, 20))).toMatchObject({ _tag: "Unproven" });
  });

  it("matches short reference tracks (12–59 cues) with offset and PAL rate while rejecting unrelated tracks", () => {
    const shortRef = conversation(7, 24);

    const shifted = shortRef.map(({ startMs, endMs }) => ({
      startMs: startMs + 3400,
      endMs: endMs + 3400,
    }));

    const exact = fitShortReference(shortRef, shifted);

    expect(exact).toMatchObject({ _tag: "Fitted", map: [{ fromMs: 0, rate: 1, offsetMs: -3400 }] });

    const palShifted = shortRef.map(({ startMs, endMs }) => ({
      startMs: Math.round(startMs * (25.025 / 24) + 2500),
      endMs: Math.round(endMs * (25.025 / 24) + 2500),
    }));

    const pal = fitShortReference(shortRef, palShifted);

    expect(pal).toMatchObject({ _tag: "Fitted", map: [{ fromMs: 0, rate: 24 / 25.025 }] });

    // Unrelated tracks of equal length must stay unproven.
    for (let seed = 40; seed < 90; seed++) {
      expect(fitShortReference(shortRef, conversation(seed, 24))).toMatchObject({
        _tag: "Unproven",
      });
    }

    // Fewer than 12 cues stay unproven.
    expect(fitShortReference(shortRef.slice(0, 10), shifted.slice(0, 10))).toMatchObject({
      _tag: "Unproven",
    });

    // Simultaneous multi-layer bursts cannot satisfy the 12-cue short-reference threshold.
    const burstRef = [
      ...Array.from({ length: 12 }, (_, i) => ({ startMs: 1000 + i * 5, endMs: 4000 })),
      ...conversation(12, 4).map((l) => ({ startMs: l.startMs + 10_000, endMs: l.endMs + 10_000 })),
    ];

    const burstOther = [
      ...Array.from({ length: 12 }, (_, i) => ({ startMs: 5000 + i * 5, endMs: 8000 })),
      ...conversation(99, 4).map((l) => ({ startMs: l.startMs + 20_000, endMs: l.endMs + 20_000 })),
    ];

    expect(fitShortReference(burstRef, burstOther)).toMatchObject({ _tag: "Unproven" });
  });

  it("clamps refined boundary offsets within MAX_TIMING_OFFSET_MS so every fitted map is valid", async () => {
    const base = conversation(1, 200);

    const results = await Promise.all(
      [300_040, -300_060].map((shift) => {
        const act =
          shift > 0
            ? activityOfLines(
                base.map((l) => ({ startMs: l.startMs + shift, endMs: l.endMs + shift })),
                (base.at(-1)?.endMs ?? 0) + shift + 10_000,
              )
            : activityOfLines(base, (base.at(-1)?.endMs ?? 0) + 10_000);

        const query =
          shift > 0
            ? base
            : base.map((l) => ({ startMs: l.startMs - shift, endMs: l.endMs - shift }));

        return fit(act, query);
      }),
    );

    for (const found of results) {
      if (Fit.$is("Fitted")(found)) expect(isValidTimingMap(found.map)).toBe(true);
    }
  });
});

describe("fitting lyrics", () => {
  const sung = conversation(3, 48);
  const activity = activityOfLines(sung, 300_000);

  it("finds how far the lyrics of another release are off", () => {
    const early = sung.map(({ startMs, endMs }) => ({
      startMs: startMs - 2200,
      endMs: endMs - 2200,
    }));

    const found = fitLyrics(activity, early);

    expect(found).toMatchObject({ _tag: "Fitted", map: [{ fromMs: 0, rate: 1 }] });

    if (Fit.$is("Fitted")(found))
      expect(Math.abs((found.map[0]?.offsetMs ?? 0) - 2200)).toBeLessThanOrEqual(FRAME_MS * 3);
  });

  it("proves nothing for another song's lyrics, or for a few lines", () => {
    for (let seed = 30; seed < 130; seed++)
      expect(fitLyrics(activity, conversation(seed, 48))).toMatchObject({ _tag: "Unproven" });

    expect(fitLyrics(activity, sung.slice(0, 10))).toMatchObject({ _tag: "Unproven" });
  });
});

describe("primary audio stream selection", () => {
  it("skips commentary and narration tracks when another audio stream exists", () => {
    expect(
      pickPrimaryAudioIndex([
        { index: 1, default: true, title: "Director's Commentary" },
        { index: 2, default: false, title: "English 5.1" },
      ]),
    ).toBe(2);

    expect(
      pickPrimaryAudioIndex([
        { index: 1, default: false, title: "French" },
        { index: 2, default: true, title: "English" },
      ]),
    ).toBe(2);

    expect(pickPrimaryAudioIndex([])).toBeUndefined();
  });

  it("validates timing map bounds for Convex persistence", () => {
    expect(isValidTimingMap([])).toBe(true);
    expect(isValidTimingMap([{ fromMs: 0, rate: 1, offsetMs: -4200 }])).toBe(true);
    expect(isValidTimingMap([{ fromMs: -1, rate: 1, offsetMs: 0 }])).toBe(false);
    expect(isValidTimingMap([{ fromMs: 0, rate: 0.5, offsetMs: 0 }])).toBe(false);
    expect(isValidTimingMap([{ fromMs: 0, rate: 1, offsetMs: 400_000 }])).toBe(false);
    expect(
      isValidTimingMap([
        { fromMs: 1000, rate: 1, offsetMs: 0 },
        { fromMs: 500, rate: 1, offsetMs: 0 },
      ]),
    ).toBe(false);
    expect(
      isValidTimingMap(
        Array.from({ length: 13 }, (_, i) => ({ fromMs: i * 1000, rate: 1, offsetMs: 0 })),
      ),
    ).toBe(false);
  });
});
