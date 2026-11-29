import * as fc from "fast-check";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  CLIP_FACTORS,
  costPerFrame,
  CPU_HEIGHTS,
  cpuEncodeHeight,
  effectiveCpus,
  type Figures,
  keyOf,
  merge,
  pictureOf,
  quotaOf,
  type RowCost,
  StoredFigures,
  throughputOf,
} from "./cpu-capacity.ts";

const cpu = { model: "AMD Ryzen 9 5950X 16-Core Processor", logicalCpus: 32, quota: undefined };

/** A row's cost: CPU seconds per frame at 1080 and 480 lines, and the CPUs one run keeps busy. */
const rowCost = fc
  .record({
    perFrame480: fc.double({ min: 0.001, max: 1, noNaN: true }),
    ratio: fc.double({ min: 1, max: 6, noNaN: true }),
    parallelism: fc.double({ min: 1, max: 32, noNaN: true }),
  })
  .map(({ perFrame480, ratio, parallelism }): RowCost => ({
    perFrame480,
    perFrame1080: perFrame480 * ratio,
    parallelism,
  }));

const figures = (rows: Figures["rows"], cpus = 32): Figures => ({
  key: keyOf(cpu, "9.0.1"),
  cpus,
  quiet: true,
  rows,
});

describe("the CPU's measured capacity", () => {
  it("reads a cgroup's quota in CPUs, and none where it sets none", () => {
    expect(quotaOf("max 100000\n")).toBeUndefined();
    expect(quotaOf("200000 100000\n")).toBe(2);
    expect(quotaOf("150000 100000")).toBe(1.5);
    expect(quotaOf("")).toBeUndefined();
    expect(effectiveCpus({ ...cpu, quota: 2 })).toBe(2);
    expect(effectiveCpus(cpu)).toBe(32);
  });

  it("keys figures by the recipe, the CPU, its quota, and the build, so any change measures again", () => {
    const key = keyOf(cpu, "ffmpeg version 9.0.1");

    for (const other of [
      keyOf({ ...cpu, model: "Intel(R) Core(TM) i3-N305" }, "ffmpeg version 9.0.1"),
      keyOf({ ...cpu, logicalCpus: 16 }, "ffmpeg version 9.0.1"),
      keyOf({ ...cpu, quota: 4 }, "ffmpeg version 9.0.1"),
      keyOf(cpu, "ffmpeg version 7.1.5"),
    ]) {
      expect(other).not.toBe(key);
    }

    expect(keyOf({ ...cpu }, "ffmpeg version 9.0.1")).toBe(key);

    // The recipe it names holds the made picture and the encoders' factors, so a new picture or
    // new factors measure again too.
    expect(key).toContain(JSON.stringify(CLIP_FACTORS));
    expect(key).toContain(JSON.stringify(pictureOf(1080, 3)));
  });

  it("keeps each row's lowest cost and most CPUs seen for one key, never another key's", () => {
    fc.assert(
      fc.property(rowCost, rowCost, rowCost, (a, b, c) => {
        const stored = figures({ "encode.cpu.h264": a, "tonemap.cpu": c });
        const merged = merge(stored, figures({ "encode.cpu.h264": b }));
        const h264 = merged.rows["encode.cpu.h264"];

        expect(h264?.perFrame1080).toBe(Math.min(a.perFrame1080, b.perFrame1080));
        expect(h264?.perFrame480).toBe(Math.min(a.perFrame480, b.perFrame480));
        expect(h264?.parallelism).toBe(Math.max(a.parallelism, b.parallelism));
        // A row only the stored figures have stays, and merging again changes nothing.
        expect(merged.rows["tonemap.cpu"]).toStrictEqual(c);
        expect(merge(merged, merged)).toStrictEqual(merged);
        // Figures measured on an idle machine stay quiet whatever is measured after them.
        expect(merge(stored, { ...figures({}), quiet: false }).quiet).toBe(true);
        expect(merge({ ...stored, quiet: false }, { ...figures({}), quiet: false }).quiet).toBe(
          false,
        );

        const elsewhere = {
          key: keyOf({ ...cpu, quota: 4 }, "9.0.1"),
          cpus: 4,
          quiet: false,
          rows: { "encode.cpu.h264": b },
        };

        expect(merge(stored, elsewhere)).toStrictEqual(elsewhere);
      }),
    );
  });

  it("puts a cost between its two measured heights by pixels, and never under a quarter of the shorter's", () => {
    const cost = { perFrame1080: 0.05, perFrame480: 0.012, parallelism: 8 };

    expect(costPerFrame(cost, 1080)).toBeCloseTo(0.05, 10);
    expect(costPerFrame(cost, 480)).toBeCloseTo(0.012, 10);
    expect(costPerFrame(cost, 720)).toBeGreaterThan(0.012);
    expect(costPerFrame(cost, 720)).toBeLessThan(0.05);
    fc.assert(
      fc.property(rowCost, fc.constantFrom(...CPU_HEIGHTS), (drawn, height) => {
        expect(costPerFrame(drawn, height)).toBeGreaterThanOrEqual(drawn.perFrame480 / 4);
      }),
    );
  });

  it("sustains fewer frames at a taller picture, and never more CPUs than the machine has", () => {
    fc.assert(
      fc.property(rowCost, fc.integer({ min: 1, max: 64 }), (cost, cpus) => {
        const throughput =
          throughputOf(figures({ "encode.cpu.hevc": cost }, cpus), "encode.cpu.hevc") ?? [];

        const rates = throughput.map(([, fps]) => fps);

        expect(throughput.map(([height]) => height)).toStrictEqual(CPU_HEIGHTS.toReversed());
        expect(rates.every((fps, index) => index === 0 || fps <= (rates[index - 1] ?? 0))).toBe(
          true,
        );
        expect(rates[0]).toBeLessThanOrEqual(
          Math.min(cost.parallelism, cpus) / costPerFrame(cost, CPU_HEIGHTS.at(-1) ?? 360) + 1e-9,
        );
      }),
    );
  });

  it("offers a software encode only up to the tallest height it keeps up at, and H.264 always at some height", () => {
    // This machine: libx264 at 1080 lines costs 1.2 CPU-seconds a second of 24 fps video.
    const fast = figures({
      "encode.cpu.h264": { perFrame1080: 0.05, perFrame480: 0.012, parallelism: 12 },
      "encode.cpu.hevc": { perFrame1080: 0.104, perFrame480: 0.025, parallelism: 10 },
      "encode.cpu.av1": { perFrame1080: 0.09, perFrame480: 0.02, parallelism: 6 },
    });

    expect(cpuEncodeHeight(fast, "h264", 24)).toBe(1080);
    expect(cpuEncodeHeight(fast, "hevc", 24)).toBe(1080);
    expect(cpuEncodeHeight(fast, "av1", 24)).toBe(1080);

    // Four CPUs: HEVC keeps up to 720 lines, AV1 nowhere; H.264 at the shortest even when it lags.
    const slow = figures(
      {
        "encode.cpu.h264": { perFrame1080: 0.2, perFrame480: 0.05, parallelism: 4 },
        "encode.cpu.hevc": { perFrame1080: 0.12, perFrame480: 0.03, parallelism: 4 },
        "encode.cpu.av1": { perFrame1080: 2, perFrame480: 0.5, parallelism: 3 },
      },
      4,
    );

    expect(cpuEncodeHeight(slow, "hevc", 24)).toBe(720);
    expect(cpuEncodeHeight(slow, "av1", 24)).toBeUndefined();
    expect(
      cpuEncodeHeight(
        {
          ...slow,
          rows: { "encode.cpu.h264": { perFrame1080: 5, perFrame480: 2, parallelism: 1 } },
        },
        "h264",
        24,
      ),
    ).toBe(360);

    // Unmeasured, every codec is offered up to the tallest height.
    expect(cpuEncodeHeight(undefined, "av1", 60)).toBe(1080);
    expect(cpuEncodeHeight(figures({}), "hevc", 24)).toBe(1080);

    // HEVC at 10 bits, the encode that keeps HDR, reads its own row, not the 8-bit one.
    const tenBit = figures(
      {
        "encode.cpu.hevc": { perFrame1080: 0.12, perFrame480: 0.03, parallelism: 4 },
        "encode.cpu.hevc10": { perFrame1080: 0.3, perFrame480: 0.06, parallelism: 4 },
      },
      4,
    );

    expect(cpuEncodeHeight(tenBit, "hevc", 24)).toBe(720);
    expect(cpuEncodeHeight(tenBit, "hevc", 24, 10)).toBe(480);
    expect(cpuEncodeHeight(slow, "hevc", 24, 10)).toBe(1080);
  });

  it("offers no taller a picture to a costlier encoder or a faster source", () => {
    fc.assert(
      fc.property(
        rowCost,
        fc.double({ min: 1, max: 4, noNaN: true }),
        fc.constantFrom(24, 30, 60),
        fc.constantFrom("h264", "hevc", "av1"),
        (cost, factor, rate, codec) => {
          const row = `encode.cpu.${codec}`;

          const height = (rows: Figures["rows"], fps: number) =>
            cpuEncodeHeight(figures(rows, 16), codec, fps) ?? 0;

          const cheap = height({ [row]: cost }, rate);

          const dear = height(
            {
              [row]: {
                ...cost,
                perFrame1080: cost.perFrame1080 * factor,
                perFrame480: cost.perFrame480 * factor,
              },
            },
            rate,
          );

          expect(dear).toBeLessThanOrEqual(cheap);
          expect(height({ [row]: cost }, rate * 2)).toBeLessThanOrEqual(cheap);
          expect(cheap).toBeLessThanOrEqual(1080);
        },
      ),
    );
  });

  it("reads saved figures back as they were, and refuses a file that is not", () => {
    const saved = figures({
      "encode.cpu.h264": { perFrame1080: 0.05, perFrame480: 0.012, parallelism: 12 },
    });

    const text = Schema.encodeSync(StoredFigures)(saved);

    expect(Schema.decodeSync(StoredFigures)(text)).toStrictEqual(saved);
    expect(() =>
      Schema.decodeSync(StoredFigures)(
        '{"key":"k","cpus":4,"rows":{"encode.cpu.h264":{"perFrame1080":0.05}}}',
      ),
    ).toThrow();
    expect(() => Schema.decodeSync(StoredFigures)('{"key":"k","cpus":"four","rows":{}}')).toThrow();
    expect(() => Schema.decodeSync(StoredFigures)("{")).toThrow();
  });
});
