import { Schema } from "effect";
import {
  assert as fcAssert,
  double as fcDouble,
  integer as fcInteger,
  property as fcProperty,
} from "fast-check";
import { assert, describe, it } from "vitest";

import { TimingTransform as TimingTransformSchema } from "./models/timing";
import {
  TIMING_OFFSET_MAX_MS,
  TIMING_OFFSET_MIN_MS,
  TIMING_RATE_SCALE_MAX,
  TIMING_RATE_SCALE_MIN,
  applyLyricTimingTransform,
  isIdentityTimingTransform,
  timingTransformCacheKey,
  timingTransformProblem,
  transformTimeMs,
  type TimedLyricLine,
  type TimingTransform,
} from "./timing-transform";

const decodeTiming = Schema.decodeUnknownSync(TimingTransformSchema);

describe("TimingTransform schema and helpers", () => {
  it("accepts valid transforms and rejects out-of-range values", () => {
    const valid = decodeTiming({
      offsetMs: -1_500,
      rateScale: 1.042708,
      source: "auto-audio",
      confidence: 0.87,
    });

    assert.deepStrictEqual(valid, {
      offsetMs: -1_500,
      rateScale: 1.042708,
      source: "auto-audio",
      confidence: 0.87,
    });
    assert.isNull(timingTransformProblem(valid));

    const minimal = decodeTiming({ offsetMs: 250, source: "manual" });

    assert.deepStrictEqual(minimal, { offsetMs: 250, source: "manual" });
    assert.isNull(timingTransformProblem(minimal));

    assert.throws(() => decodeTiming({ offsetMs: TIMING_OFFSET_MAX_MS + 1, source: "manual" }));
    assert.throws(() => decodeTiming({ offsetMs: TIMING_OFFSET_MIN_MS - 1, source: "manual" }));
    assert.throws(() => decodeTiming({ offsetMs: 12.5, source: "manual" }));
    assert.throws(() =>
      decodeTiming({ offsetMs: 0, rateScale: TIMING_RATE_SCALE_MAX + 0.01, source: "manual" }),
    );
    assert.throws(() =>
      decodeTiming({ offsetMs: 0, rateScale: TIMING_RATE_SCALE_MIN - 0.01, source: "manual" }),
    );
    assert.throws(() => decodeTiming({ offsetMs: 0, source: "auto-audio", confidence: 1.5 }));
    assert.throws(() => decodeTiming({ offsetMs: 0, source: "unknown" }));

    assert.isNotNull(
      timingTransformProblem({ offsetMs: TIMING_OFFSET_MAX_MS + 1, source: "manual" }),
    );
    assert.isNotNull(timingTransformProblem({ offsetMs: 0, rateScale: 0.5, source: "manual" }));
    assert.isNotNull(
      timingTransformProblem({ offsetMs: 0, source: "auto-reference", confidence: -0.1 }),
    );
  });

  it("identifies identity transforms and produces distinct cache keys", () => {
    assert.isTrue(isIdentityTimingTransform(undefined));
    assert.isTrue(isIdentityTimingTransform({ offsetMs: 0 }));
    assert.isTrue(isIdentityTimingTransform({ offsetMs: 0, rateScale: 1 }));
    assert.isFalse(isIdentityTimingTransform({ offsetMs: 100 }));
    assert.isFalse(isIdentityTimingTransform({ offsetMs: 0, rateScale: 1.042708 }));

    assert.strictEqual(timingTransformCacheKey(undefined), "");
    assert.strictEqual(timingTransformCacheKey({ offsetMs: 0, rateScale: 1 }), "");
    assert.notStrictEqual(
      timingTransformCacheKey({ offsetMs: 500 }),
      timingTransformCacheKey({ offsetMs: -500 }),
    );
    assert.notStrictEqual(
      timingTransformCacheKey({ offsetMs: 500, rateScale: 1 }),
      timingTransformCacheKey({ offsetMs: 500, rateScale: 1.042708 }),
    );
  });

  it("transforms timestamps and clamps negative values to 0", () => {
    assert.strictEqual(transformTimeMs(10_000, undefined), 10_000);
    assert.strictEqual(transformTimeMs(10_000, { offsetMs: 500 }), 10_500);
    assert.strictEqual(transformTimeMs(10_000, { offsetMs: -12_000 }), 0);
    assert.strictEqual(transformTimeMs(10_000, { offsetMs: -200, rateScale: 1.05 }), 10_300);
  });

  it("applies offsetMs and rateScale to lyric lines and word-level timestamps", () => {
    const lines: ReadonlyArray<TimedLyricLine> = [
      {
        text: "Hello world",
        startMs: 1_000,
        endMs: 3_000,
        voice: "v1",
        words: [
          { text: "Hello", startMs: 1_000, endMs: 1_800 },
          { text: "world", startMs: 2_000, endMs: null },
        ],
      },
      {
        text: "Second line",
        startMs: 5_000,
        endMs: null,
        voice: null,
        words: null,
      },
    ];

    const transform: TimingTransform = { offsetMs: -1_500, rateScale: 1.05, source: "manual" };
    const shifted = applyLyricTimingTransform(lines, transform);

    assert.deepStrictEqual(shifted, [
      {
        text: "Hello world",
        startMs: 0,
        endMs: 1_650,
        voice: "v1",
        words: [
          { text: "Hello", startMs: 0, endMs: 390 },
          { text: "world", startMs: 600, endMs: null },
        ],
      },
      {
        text: "Second line",
        startMs: 3_750,
        endMs: null,
        voice: null,
        words: null,
      },
    ]);

    assert.deepStrictEqual(applyLyricTimingTransform(lines, undefined), [...lines]);
  });

  it("preserves non-negativity and endMs >= startMs for all bounded transforms", () => {
    fcAssert(
      fcProperty(
        fcInteger({ min: 0, max: 7_200_000 }),
        fcInteger({ min: 0, max: 30_000 }),
        fcInteger({ min: TIMING_OFFSET_MIN_MS, max: TIMING_OFFSET_MAX_MS }),
        fcDouble({ min: TIMING_RATE_SCALE_MIN, max: TIMING_RATE_SCALE_MAX, noNaN: true }),
        (startMs, durationMs, offsetMs, rateScale) => {
          const endMs = startMs + durationMs;

          const [line] = applyLyricTimingTransform(
            [
              {
                text: "line",
                startMs,
                endMs,
                voice: null,
                words: [{ text: "word", startMs, endMs }],
              },
            ],
            { offsetMs, rateScale },
          );

          assert.isDefined(line);
          assert.isAtLeast(line.startMs, 0);
          assert.isAtLeast(line.endMs, line.startMs);
          const word = line.words[0];

          assert.isDefined(word);
          assert.isAtLeast(word.startMs, 0);
          assert.isAtLeast(word.endMs, word.startMs);
        },
      ),
    );
  });
});
