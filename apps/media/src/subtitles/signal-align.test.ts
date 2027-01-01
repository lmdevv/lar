import { assert, describe, it } from "vitest";

import {
  type ActivityInterval,
  FRAMERATE_RATIOS,
  alignIntervals,
  alignSignalToIntervals,
  applyAlignmentTime,
  fftInPlace,
  nextPow2,
} from "./signal-align.ts";
import { isSdhCueText, parseWebVttCues, retimeWebVtt } from "./subtitle-sync.ts";

/** Non-periodic pseudo-random dialogue schedule so correlation peaks are unambiguous. */
const syntheticDialogue = (count: number): ReadonlyArray<ActivityInterval> => {
  const intervals: Array<ActivityInterval> = [];
  let cursor = 2400;
  let state = 0x1357_9bdf;

  const nextRand = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;

    return state / 0x1_0000_0000;
  };

  for (let i = 0; i < count; i += 1) {
    const duration = 1200 + Math.round(nextRand() * 2400);
    const gap = 800 + Math.round(nextRand() * 4800);

    intervals.push({ startMs: cursor, endMs: cursor + duration });
    cursor += duration + gap;
  }

  return intervals;
};

describe("signal-align DSP core", () => {
  it("roundtrips radix-2 FFT and inverse FFT within floating-point tolerance", () => {
    const n = 64;
    const original = new Float64Array(n);

    for (let i = 0; i < n; i += 1) original[i] = Math.sin(i * 0.37) + 0.5 * Math.cos(i * 1.13);

    const re = new Float64Array(original);
    const im = new Float64Array(n);

    fftInPlace(re, im, false);
    fftInPlace(re, im, true);

    for (let i = 0; i < n; i += 1) {
      assert.closeTo(re[i] ?? 0, original[i] ?? 0, 1e-9);
      assert.closeTo(im[i] ?? 0, 0, 1e-9);
    }
  });

  it("recovers positive and negative constant offsets tightly", () => {
    const reference = syntheticDialogue(24);

    const positiveShifted = reference
      .map((cue) => ({
        startMs: cue.startMs - 3480,
        endMs: cue.endMs - 3480,
      }))
      .filter((cue) => cue.startMs >= 0);

    const positive = alignIntervals(reference, positiveShifted, { allowSplits: false });

    assert.strictEqual(positive.status, "aligned");
    assert.strictEqual(positive.transform, "offset");
    assert.strictEqual(positive.rateScale, 1);
    assert.closeTo(positive.offsetMs, 3480, 40);
    assert.isAbove(positive.alignedScore, 0.8);

    const negativeShifted = reference.map((cue) => ({
      startMs: cue.startMs + 4220,
      endMs: cue.endMs + 4220,
    }));

    const negative = alignIntervals(reference, negativeShifted, { allowSplits: false });

    assert.strictEqual(negative.status, "aligned");
    assert.closeTo(negative.offsetMs, -4220, 40);
    assert.isAbove(negative.alignedScore, 0.8);
  });

  it("recognizes an already-synced track without shifting it", () => {
    const reference = syntheticDialogue(20);

    const jittered = reference.map((cue, index) => {
      const delta = index % 2 === 0 ? 30 : -30;

      return { startMs: cue.startMs + delta, endMs: cue.endMs + delta };
    });

    const result = alignIntervals(reference, jittered);

    assert.strictEqual(result.status, "already-synced");
    assert.strictEqual(result.offsetMs, 0);
    assert.strictEqual(result.rateScale, 1);
    assert.deepStrictEqual(result.splits, []);
  });

  it("recovers PAL 25 fps to NTSC 23.976 fps linear framerate drift", () => {
    const reference = syntheticDialogue(40);
    const palToNtsc = FRAMERATE_RATIOS[1] ?? 25 / (24_000 / 1001);
    const trueOffset = 1600;

    // Query was authored at 25 fps so `t_ref = t_query * palToNtsc + trueOffset`.
    const driftedQuery = reference
      .map((cue) => ({
        startMs: Math.round((cue.startMs - trueOffset) / palToNtsc),
        endMs: Math.round((cue.endMs - trueOffset) / palToNtsc),
      }))
      .filter((cue) => cue.startMs >= 0);

    const result = alignIntervals(reference, driftedQuery);

    assert.strictEqual(result.status, "aligned");
    assert.strictEqual(result.transform, "affine");
    assert.closeTo(result.rateScale, palToNtsc, 1e-4);
    assert.closeTo(result.offsetMs, trueOffset, 60);
    assert.isAbove(result.alignedScore, 0.85);
  });

  it("recovers a mid-file cut with piecewise dynamic programming", () => {
    const query = syntheticDialogue(30);
    const cutIndex = 15;
    const firstOffset = 1200;
    const secondOffset = 10_400;

    const reference = query.map((cue, index) => {
      const delta = index < cutIndex ? firstOffset : secondOffset;

      return { startMs: cue.startMs + delta, endMs: cue.endMs + delta };
    });

    const result = alignIntervals(reference, query, { allowRateSearch: false });

    assert.strictEqual(result.status, "aligned");
    assert.strictEqual(result.transform, "piecewise");
    assert.strictEqual(result.splits.length, 2);
    assert.closeTo(result.splits[0]?.offsetMs ?? 0, firstOffset, 60);
    assert.closeTo(result.splits[1]?.offsetMs ?? 0, secondOffset, 60);
    assert.isAbove(result.alignedScore, 0.85);

    const earlyMapped = applyAlignmentTime(
      query[2]?.startMs ?? 0,
      result.rateScale,
      result.offsetMs,
      result.splits,
    );

    const lateMapped = applyAlignmentTime(
      query[25]?.startMs ?? 0,
      result.rateScale,
      result.offsetMs,
      result.splits,
    );

    assert.closeTo(earlyMapped, reference[2]?.startMs ?? 0, 60);
    assert.closeTo(lateMapped, reference[25]?.startMs ?? 0, 60);
  });

  it("rejects uncorrelated cues and flat/silent reference signals", () => {
    const reference = syntheticDialogue(24);

    const unrelated: ReadonlyArray<ActivityInterval> = Array.from({ length: 24 }, (_, i) => ({
      startMs: 1000 + i * 7100,
      endMs: 1000 + i * 7100 + 900,
    }));

    const uncorrelated = alignIntervals(reference, unrelated);

    assert.strictEqual(uncorrelated.status, "skipped-low-confidence");
    assert.strictEqual(uncorrelated.offsetMs, 0);

    const silentRef = new Float64Array(4000);
    const silent = alignSignalToIntervals(silentRef, 20, reference);

    assert.strictEqual(silent.status, "skipped-low-confidence");
  });

  it("bounds nextPow2 without signed 32-bit overflow and ignores far-future stray cues", () => {
    assert.strictEqual(nextPow2(0), 1);
    assert.strictEqual(nextPow2(1), 1);
    assert.strictEqual(nextPow2(17), 32);
    assert.strictEqual(nextPow2(2 ** 31), 1_048_576);
    assert.strictEqual(nextPow2(Number.MAX_SAFE_INTEGER), 1_048_576);
    assert.strictEqual(nextPow2(Number.POSITIVE_INFINITY), 1);

    const reference = syntheticDialogue(24);

    const strayCue: ActivityInterval = {
      startMs: 999 * 3_600_000,
      endMs: 999 * 3_600_000 + 2000,
    };

    const shiftedWithStray: ReadonlyArray<ActivityInterval> = [
      ...reference
        .map((cue) => ({
          startMs: cue.startMs - 3480,
          endMs: cue.endMs - 3480,
        }))
        .filter((cue) => cue.startMs >= 0),
      strayCue,
    ];

    // Tier 1 (alignIntervals): stray 999h cue must not OOM or collapse activeFraction.
    const tier1 = alignIntervals(reference, shiftedWithStray, { allowSplits: false });

    assert.strictEqual(tier1.status, "aligned");
    assert.closeTo(tier1.offsetMs, 3480, 40);
    assert.isAbove(tier1.alignedScore, 0.8);

    // Tier 2 (alignSignalToIntervals): huge cue and huge maxOffsetMs stay bounded and fast.
    const maxRefEnd = reference.reduce((max, cue) => Math.max(max, cue.endMs), 0);
    const refBins = Math.ceil(maxRefEnd / 20) + 1;
    const refSignal = new Float64Array(refBins);

    for (const cue of reference) {
      const lo = Math.max(0, Math.floor(cue.startMs / 20));
      const hi = Math.min(refBins, Math.ceil(cue.endMs / 20));

      for (let i = lo; i < hi; i += 1) refSignal[i] = 1;
    }

    const tier2 = alignSignalToIntervals(refSignal, 20, shiftedWithStray, {
      allowSplits: false,
      maxOffsetMs: 1_000_000_000,
    });

    assert.strictEqual(tier2.status, "aligned");
    assert.closeTo(tier2.offsetMs, 3480, 40);
  });

  it("recovers a mid-file negative-offset cut whose late second-half cues extend past reference end", () => {
    // Reference spans ~90s; second half of query is shifted +45s (sitting at 90s..135s, requiring -45s offset).
    const reference = syntheticDialogue(18);
    const totalRefMs = reference.at(-1)?.endMs ?? 0;

    assert.isAbove(totalRefMs, 70_000);
    assert.isBelow(totalRefMs, 130_000);

    const cutIndex = 9;
    const lateShiftMs = 45_000;

    const query = reference.map((cue, index) => ({
      startMs: index < cutIndex ? cue.startMs : cue.startMs + lateShiftMs,
      endMs: index < cutIndex ? cue.endMs : cue.endMs + lateShiftMs,
    }));

    const result = alignIntervals(reference, query, { allowRateSearch: false });

    assert.strictEqual(result.status, "aligned");
    assert.strictEqual(result.transform, "piecewise");
    assert.strictEqual(result.splits.length, 2);
    assert.closeTo(result.splits[0]?.offsetMs ?? 999, 0, 80);
    assert.closeTo(result.splits[1]?.offsetMs ?? 0, -lateShiftMs, 80);
    assert.isAbove(result.alignedScore, 0.85);
  });

  it("rejects ambiguous repeating-motif periodic signals with tied correlation peaks", () => {
    // Build a strictly repeating 12s motif (6 identical cycles in reference, 2 cycles in query)
    // so multiple lags produce identical high-z-score correlation peaks.
    const motifOffsets: ReadonlyArray<readonly [number, number]> = [
      [500, 1400],
      [2600, 4100],
      [6200, 7300],
      [8900, 10_200],
    ];

    const periodMs = 12_000;
    const reference: Array<ActivityInterval> = [];

    for (let cycle = 0; cycle < 6; cycle += 1) {
      for (const [start, end] of motifOffsets) {
        reference.push({
          startMs: cycle * periodMs + start,
          endMs: cycle * periodMs + end,
        });
      }
    }

    const query: Array<ActivityInterval> = [];

    for (let cycle = 1; cycle < 3; cycle += 1) {
      for (const [start, end] of motifOffsets) {
        query.push({
          startMs: cycle * periodMs + start + 3500,
          endMs: cycle * periodMs + end + 3500,
        });
      }
    }

    const result = alignIntervals(reference, query, {
      allowRateSearch: false,
      allowSplits: false,
    });

    assert.strictEqual(result.status, "skipped-low-confidence");
    assert.strictEqual(result.offsetMs, 0);
  });
});

describe("WebVTT parser, SDH filter, and retimer", () => {
  it("excludes pure SDH cues from speech scoring while preserving headers, positioning, and SDH text", () => {
    const vtt = [
      "WEBVTT - Example Track",
      "",
      "NOTE",
      "00:00:00.000 --> 00:00:01.000 should never be retimed inside a NOTE block",
      "",
      "STYLE",
      "::cue { color: white; }",
      "",
      "cue-1",
      "00:00:01.000 --> 00:00:03.000 align:start position:10%",
      "[dramatic music]",
      "",
      "cue-2",
      "00:00:04.000 --> 00:00:06.500 line:85%",
      "<i>[sighs]</i> We have to leave now.",
      "",
      "00:00:08.000 --> 00:00:10.000",
      "♪ Singing in the rain ♪",
      "",
      "00:00:11.000 --> 00:00:13.000",
      "(laughter)",
      "",
    ].join("\n");

    const cues = parseWebVttCues(vtt);

    assert.strictEqual(cues.length, 4);
    assert.isTrue(cues[0]?.sdh);
    assert.isFalse(cues[1]?.sdh);
    assert.isTrue(cues[2]?.sdh);
    assert.isTrue(cues[3]?.sdh);
    assert.isTrue(isSdhCueText("[music]"));
    assert.isTrue(isSdhCueText("♪ la la ♪"));
    assert.isTrue(isSdhCueText("(laughter)"));
    assert.isFalse(isSdhCueText("[sighs] Ready?"));

    const retimed = retimeWebVtt(vtt, { offsetMs: 2500, rateScale: 1, splits: [] });

    assert.include(retimed, "WEBVTT - Example Track");
    assert.include(
      retimed,
      "00:00:00.000 --> 00:00:01.000 should never be retimed inside a NOTE block",
    );
    assert.include(retimed, "::cue { color: white; }");
    assert.include(
      retimed,
      "00:00:03.500 --> 00:00:05.500 align:start position:10%\n[dramatic music]",
    );
    assert.include(
      retimed,
      "00:00:06.500 --> 00:00:09.000 line:85%\n<i>[sighs]</i> We have to leave now.",
    );
    assert.include(retimed, "00:00:10.500 --> 00:00:12.500\n♪ Singing in the rain ♪");
    assert.include(retimed, "00:00:13.500 --> 00:00:15.500\n(laughter)");
  });

  it("assigns one segment offset per cue across positive and negative piecewise splits without stretching, crushing, or reordering cues", () => {
    const vtt = [
      "WEBVTT",
      "",
      "00:00:05.000 --> 00:00:07.000",
      "Before cut",
      "",
      "00:00:18.500 --> 00:00:20.500",
      "[music before cut]",
      "",
      "00:00:19.000 --> 00:00:21.000",
      "[music straddling]",
      "",
      "00:00:21.500 --> 00:00:23.500",
      "After cut",
      "",
    ].join("\n");

    const positiveRetimed = retimeWebVtt(vtt, {
      offsetMs: 0,
      rateScale: 1,
      splits: [
        { fromMs: 0, offsetMs: 0 },
        { fromMs: 20_000, offsetMs: 10_000 },
      ],
    });

    const positiveCues = parseWebVttCues(positiveRetimed);

    assert.strictEqual(positiveCues.length, 4);

    for (const cue of positiveCues) {
      assert.strictEqual(cue.endMs - cue.startMs, 2000);
    }

    assert.strictEqual(positiveCues[1]?.startMs, 18_500);
    assert.strictEqual(positiveCues[1]?.endMs, 20_500);
    assert.strictEqual(positiveCues[2]?.startMs, 29_000);
    assert.strictEqual(positiveCues[2]?.endMs, 31_000);
    assert.strictEqual(positiveCues[3]?.startMs, 31_500);

    const negativeRetimed = retimeWebVtt(vtt, {
      offsetMs: 0,
      rateScale: 1,
      splits: [
        { fromMs: 0, offsetMs: 0 },
        { fromMs: 20_000, offsetMs: -10_000 },
      ],
    });

    const negativeCues = parseWebVttCues(negativeRetimed);

    assert.strictEqual(negativeCues.length, 4);

    for (let i = 0; i < negativeCues.length; i += 1) {
      const cue = negativeCues[i];
      const next = negativeCues[i + 1];

      assert.isDefined(cue);
      assert.strictEqual(cue.endMs - cue.startMs, 2000);

      if (next !== undefined) {
        assert.isAtMost(cue.startMs, next.startMs);
      }
    }

    // Post-cut dialogue stays accurately aligned at 11.5s..13.5s.
    assert.strictEqual(negativeCues[3]?.startMs, 11_500);
    assert.strictEqual(negativeCues[3]?.endMs, 13_500);
  });

  it("retimes CR-only WebVTT files and shifts inline cue timestamps clamped to each cue range", () => {
    const crVtt = [
      "WEBVTT",
      "",
      "NOTE <00:00:01.000> untouched in note",
      "",
      "00:00:02.000 --> 00:00:05.000",
      "Hello <00:00:03.250>world <00:04.500>today",
      "",
      "999:00:00.000 --> 999:00:02.000",
      "Stray far-future cue",
      "",
    ].join("\r");

    const retimed = retimeWebVtt(crVtt, { offsetMs: 2500, rateScale: 1, splits: [] });

    assert.isFalse(retimed.includes("\n"));
    assert.include(retimed, "NOTE <00:00:01.000> untouched in note");
    assert.include(
      retimed,
      "00:00:04.500 --> 00:00:07.500\rHello <00:00:05.750>world <00:00:07.000>today",
    );
    assert.include(retimed, "999:00:02.500 --> 999:00:04.500\rStray far-future cue");

    // Inline timestamps near negative shift boundaries clamp inside `[newStart, newEnd]`.
    const clamped = retimeWebVtt(
      "WEBVTT\n\n00:00:02.000 --> 00:00:04.000\nHi <00:00:02.500>there <00:03.500>now\n",
      { offsetMs: -3000, rateScale: 1, splits: [] },
    );

    assert.include(
      clamped,
      "00:00:00.000 --> 00:00:01.000\nHi <00:00:00.000>there <00:00:00.500>now",
    );
  });
});
