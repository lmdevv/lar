import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { CPU_HEIGHTS, cpuEncodeHeight, effectiveCpus, keyOf, MeasuredRow } from "./cpu-capacity.ts";
import * as CpuMeasurement from "./cpu-measurement.ts";

const hasFfmpeg = await ffmpegAvailable();

const tools = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg" })),
  Layer.provideMerge(NodeServices.layer),
);

describe.skipIf(!hasFfmpeg)("measuring the CPU", () => {
  layer(tools, { excludeTestServices: true, timeout: "180 seconds" })((it) => {
    it.effect(
      "measures every row through the service's own chains, a taller picture costing more, keyed by this CPU and build",
      () =>
        Effect.gen(function* () {
          const cpu = yield* CpuMeasurement.identify();
          const figures = yield* CpuMeasurement.measure(cpu, "ffmpeg version test", Effect.void);

          assert.strictEqual(figures.key, keyOf(cpu, "ffmpeg version test"));
          assert.strictEqual(figures.cpus, effectiveCpus(cpu));
          assert.isAbove(cpu.logicalCpus, 0);

          for (const row of MeasuredRow.literals) {
            const cost = figures.rows[row];

            assert.isDefined(cost, row);
            assert.isAbove(cost.perFrame480, 0, row);
            assert.isAbove(cost.perFrame1080, cost.perFrame480, row);
            assert.isAtLeast(cost.parallelism, 1, row);
            assert.isAtMost(cost.parallelism, effectiveCpus(cpu) + 0.5, row);
          }

          // H.264 is offered on any CPU, at one of the heights a software encode may take.
          assert.include(CPU_HEIGHTS, cpuEncodeHeight(figures, "h264", 24));
        }),
      180_000,
    );
  });
});
