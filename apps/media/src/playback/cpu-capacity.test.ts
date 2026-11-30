import * as fc from "fast-check";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  costPerFrame,
  CPU_HEIGHTS,
  CPU_MARGIN,
  cpuEncodeHeight,
  effectiveCpus,
  fastestAt,
  type Figures,
  keyOf,
  merge,
  quotaOf,
  type RowCost,
  StoredFigures,
} from "./cpu-capacity.ts";

const cpu = { model: "AMD Ryzen 9 5950X 16-Core Processor", logicalCpus: 32, quota: undefined };

/** A row's cost: CPU seconds per frame at 1080 and 480 lines. */
const rowCost = fc
  .record({
    perFrame480: fc.double({ min: 0.001, max: 1, noNaN: true }),
    ratio: fc.double({ min: 1, max: 6, noNaN: true }),
  })
  .map(({ perFrame480, ratio }): RowCost => ({ perFrame480, perFrame1080: perFrame480 * ratio }));

const figures = (rows: Figures["rows"], cpus = 32): Figures => ({
  key: keyOf("recipe", cpu, "9.0.1"),
  cpus,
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

  it("keys figures by what the measurement runs, the CPU, its quota, and the build, so any change measures again", () => {
    const key = keyOf("recipe", cpu, "ffmpeg version 9.0.1");

    for (const other of [
      keyOf("recipe with another preset", cpu, "ffmpeg version 9.0.1"),
      keyOf("recipe", { ...cpu, model: "Intel(R) Core(TM) i3-N305" }, "ffmpeg version 9.0.1"),
      keyOf("recipe", { ...cpu, logicalCpus: 16 }, "ffmpeg version 9.0.1"),
      keyOf("recipe", { ...cpu, quota: 4 }, "ffmpeg version 9.0.1"),
      keyOf("recipe", cpu, "ffmpeg version 7.1.5"),
    ]) {
      expect(other).not.toBe(key);
    }

    expect(keyOf("recipe", { ...cpu }, "ffmpeg version 9.0.1")).toBe(key);
  });

  it("keeps each row's lowest cost for one key, never another key's", () => {
    fc.assert(
      fc.property(rowCost, rowCost, rowCost, (a, b, c) => {
        const stored = figures({ "encode.cpu.h264": a, "encode.cpu.av1": c });
        const merged = merge(stored, figures({ "encode.cpu.h264": b }));
        const h264 = merged.rows["encode.cpu.h264"];

        expect(h264?.perFrame1080).toBe(Math.min(a.perFrame1080, b.perFrame1080));
        expect(h264?.perFrame480).toBe(Math.min(a.perFrame480, b.perFrame480));
        // A row only the stored figures have stays, and merging again changes nothing.
        expect(merged.rows["encode.cpu.av1"]).toStrictEqual(c);
        expect(merge(merged, merged)).toStrictEqual(merged);

        const elsewhere: Figures = {
          key: keyOf("recipe", { ...cpu, quota: 4 }, "9.0.1"),
          cpus: 4,
          rows: { "encode.cpu.h264": b },
        };

        expect(merge(stored, elsewhere)).toStrictEqual(elsewhere);
      }),
    );
  });

  it("puts a cost between its two measured heights by pixels, and never under a quarter of the shorter's", () => {
    const cost = { perFrame1080: 0.05, perFrame480: 0.012 };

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

  it("offers every size one encode really keeps up at: none runs faster than the CPUs over its cost", () => {
    fc.assert(
      fc.property(
        rowCost,
        fc.integer({ min: 1, max: 64 }),
        fc.double({ min: 0.05, max: 1, noNaN: true }),
        fc.constantFrom(24_000 / 1001, 25, 30_000 / 1001, 50, 60_000 / 1001),
        fc.constantFrom(...CPU_HEIGHTS),
        (cost, cpus, share, rate, height) => {
          const measured = figures({ "encode.cpu.hevc": cost }, cpus);
          // A real encode keeps some share of the CPUs busy, never more than all of them.
          const real = (share * cpus) / costPerFrame(cost, height);

          expect(fastestAt(measured, "encode.cpu.hevc", height)).toBeGreaterThanOrEqual(real);

          if (real >= CPU_MARGIN * rate) {
            expect(cpuEncodeHeight(measured, "hevc", rate) ?? 0).toBeGreaterThanOrEqual(height);
          }
        },
      ),
    );
  });

  it("offers a software encode up to the tallest height it can run at 1.25 times the source's rate, and H.264 always at some height", () => {
    // This host's quiet figures: 32 CPUs carry every encode at 1080 lines at 59.94 fps.
    const host = figures({
      "encode.cpu.h264": { perFrame1080: 0.045, perFrame480: 0.011 },
      "encode.cpu.hevc": { perFrame1080: 0.14, perFrame480: 0.04 },
      "encode.cpu.hevc10": { perFrame1080: 0.168, perFrame480: 0.05 },
      "encode.cpu.av1": { perFrame1080: 0.039, perFrame480: 0.02 },
    });

    for (const [codec, depth] of [
      ["h264", 8],
      ["hevc", 8],
      ["hevc", 10],
      ["av1", 8],
    ] as const) {
      expect(cpuEncodeHeight(host, codec, 60_000 / 1001, depth)).toBe(1080);
    }

    // Four CPUs. H.264 at 1080 runs at up to 4 / 0.045 = 88.9 fps, over 1.25 × 59.94.
    const four = figures(
      {
        "encode.cpu.h264": { perFrame1080: 0.045, perFrame480: 0.011 },
        "encode.cpu.hevc": { perFrame1080: 0.14, perFrame480: 0.04 },
        "encode.cpu.hevc10": { perFrame1080: 0.4, perFrame480: 0.08 },
        "encode.cpu.av1": { perFrame1080: 2, perFrame480: 0.5 },
      },
      4,
    );

    expect(cpuEncodeHeight(four, "h264", 60_000 / 1001)).toBe(1080);
    // HEVC at 1080 runs at up to 28.6 fps, under 1.25 × 24; at 720 at 56.5; at 576 at 78.7.
    expect(cpuEncodeHeight(four, "hevc", 24)).toBe(720);
    expect(cpuEncodeHeight(four, "hevc", 60)).toBe(576);
    // HEVC at 10 bits, the encode that keeps HDR, reads its own row: 22.4 fps at 720, 34.9 at 576.
    expect(cpuEncodeHeight(four, "hevc", 24, 10)).toBe(576);
    // AV1 runs at up to 11.8 fps at 360 lines: not offered on this CPU.
    expect(cpuEncodeHeight(four, "av1", 24)).toBeUndefined();
    // H.264 at the shortest even where it runs slower than that.
    expect(
      cpuEncodeHeight(
        { ...four, rows: { "encode.cpu.h264": { perFrame1080: 5, perFrame480: 2 } } },
        "h264",
        24,
      ),
    ).toBe(360);

    // Unmeasured, every codec is offered up to the tallest height, as with no figures at all.
    expect(cpuEncodeHeight(undefined, "av1", 60)).toBe(1080);
    expect(cpuEncodeHeight(figures({}), "hevc", 24)).toBe(1080);
  });

  it("offers no taller a picture to a costlier encoder, a faster source, or fewer CPUs", () => {
    fc.assert(
      fc.property(
        rowCost,
        fc.double({ min: 1, max: 4, noNaN: true }),
        fc.constantFrom(24, 30, 60),
        fc.constantFrom("h264", "hevc", "av1"),
        fc.integer({ min: 1, max: 32 }),
        (cost, factor, rate, codec, cpus) => {
          const row = `encode.cpu.${codec}`;

          const height = (rows: Figures["rows"], fps: number, on = cpus) =>
            cpuEncodeHeight(figures(rows, on), codec, fps) ?? 0;

          const cheap = height({ [row]: cost }, rate);

          const dear = height(
            {
              [row]: {
                perFrame1080: cost.perFrame1080 * factor,
                perFrame480: cost.perFrame480 * factor,
              },
            },
            rate,
          );

          expect(dear).toBeLessThanOrEqual(cheap);
          expect(height({ [row]: cost }, rate * 2)).toBeLessThanOrEqual(cheap);
          expect(height({ [row]: cost }, rate, Math.max(1, cpus - 1))).toBeLessThanOrEqual(cheap);
          expect(cheap).toBeLessThanOrEqual(1080);
        },
      ),
    );
  });

  it("reads saved figures back as they were, and refuses a file that is not, or a cost no run can have", () => {
    const saved = figures({ "encode.cpu.h264": { perFrame1080: 0.05, perFrame480: 0.012 } });
    const text = Schema.encodeSync(StoredFigures)(saved);

    expect(Schema.decodeSync(StoredFigures)(text)).toStrictEqual(saved);

    for (const broken of [
      '{"key":"k","cpus":4,"rows":{"encode.cpu.h264":{"perFrame1080":0.05}}}',
      '{"key":"k","cpus":"four","rows":{}}',
      '{"key":"k","cpus":4,"rows":{"encode.cpu.h264":{"perFrame1080":-0.05,"perFrame480":0.01}}}',
      '{"key":"k","cpus":4,"rows":{"encode.cpu.h264":{"perFrame1080":0.05,"perFrame480":0}}}',
      '{"key":"k","cpus":0,"rows":{}}',
      "{",
    ]) {
      expect(() => Schema.decodeSync(StoredFigures)(broken)).toThrow();
    }
  });
});
