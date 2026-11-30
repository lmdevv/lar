import { NodeServices } from "@effect/platform-node";
import { assert, describe, it as plain, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";

import { probeFile } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { effectiveCpus, keyOf, MEASURED_HEIGHTS, pictureOf } from "./cpu-capacity.ts";
import * as CpuMeasurement from "./cpu-measurement.ts";
import { hdrTarget, sdrTarget } from "./video-ops.ts";

const hasFfmpeg = await ffmpegAvailable();

/** The real tools, measuring H.264 alone: a few CPU-seconds even at the lowest priority. */
const tools = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg" })),
  Layer.provideMerge(Layer.succeed(CpuMeasurement.MeasuredRows, ["encode.cpu.h264"])),
  Layer.provideMerge(NodeServices.layer),
);

describe("whether other processes left the machine idle", () => {
  plain(
    "takes the run's own CPU time out of the machine's, and knows nothing without both counts",
    () => {
      // 32 CPUs for a second: 3,200 ticks. The run used 5 CPU-seconds, 500 of them.
      const before = { busy: 10_000, total: 100_000 };

      // Twelve busy loops beside it: 1,200 ticks more.
      const loaded = CpuMeasurement.othersShare(before, { busy: 11_700, total: 103_200 }, 5);

      assert.closeTo(loaded ?? 0, 0.375, 1e-9);
      // Nothing else: what it counted was the run's own, or less, as ticks round down.
      assert.strictEqual(
        CpuMeasurement.othersShare(before, { busy: 10_450, total: 103_200 }, 5),
        0,
      );
      assert.isUndefined(CpuMeasurement.othersShare(undefined, { busy: 1, total: 2 }, 0));
      assert.isUndefined(CpuMeasurement.othersShare(before, before, 0));

      const figures = { key: "k", cpus: 32, rows: {} };

      assert.isTrue(CpuMeasurement.quiet({ figures, busiest: 0.05 }));
      assert.isFalse(CpuMeasurement.quiet({ figures, busiest: loaded }));
      assert.isFalse(CpuMeasurement.quiet({ figures, busiest: undefined }));
    },
  );
});

describe.skipIf(!hasFfmpeg)("measuring the CPU", () => {
  layer(tools, { excludeTestServices: true, timeout: "180 seconds" })((it) => {
    it.effect(
      "measures a row through the service's own chain, a taller picture costing more, keyed by what it runs on this CPU and build",
      () =>
        Effect.gen(function* () {
          const cpu = yield* CpuMeasurement.identify();
          const measured = yield* CpuMeasurement.measure(cpu, "ffmpeg version test", Effect.void);
          const cost = measured.figures.rows["encode.cpu.h264"];

          assert.strictEqual(
            measured.figures.key,
            keyOf(CpuMeasurement.recipe, cpu, "ffmpeg version test"),
          );
          assert.strictEqual(measured.figures.cpus, effectiveCpus(cpu));
          assert.isAbove(cpu.logicalCpus, 0);
          assert.deepStrictEqual(Object.keys(measured.figures.rows), ["encode.cpu.h264"]);
          assert.isDefined(cost);
          assert.isAbove(cost.perFrame480, 0);
          assert.isAbove(cost.perFrame1080, cost.perFrame480);

          // Where the kernel counts the machine's CPU time, the share others kept busy is known.
          if (process.platform === "linux") {
            assert.isAtLeast(measured.busiest ?? -1, 0);
            assert.isAtMost(measured.busiest ?? 2, 1);
          }
        }),
      180_000,
    );

    it.effect(
      "plans each clip's runs as a probe of the made clip plans them",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const mediaTools = yield* MediaTools.Service;
          const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-cpu-clips-" });

          for (const [kind, target] of [
            ["sdr", sdrTarget("h264")],
            ["sdr", sdrTarget("hevc")],
            ["sdr", sdrTarget("av1")],
            ["pq", hdrTarget("hdr10")],
          ] as const) {
            const clip = path.join(folder, CpuMeasurement.CLIPS[kind].file);

            if (!(yield* fs.exists(clip))) {
              yield* mediaTools.ffmpeg([
                "-hide_banner",
                "-nostdin",
                "-v",
                "error",
                "-y",
                "-f",
                "lavfi",
                "-i",
                pictureOf(1080, 1),
                ...CpuMeasurement.CLIPS[kind].args,
                clip,
              ]);
            }

            const probed = (yield* probeFile(clip)).video;

            assert.isDefined(probed, kind);

            for (const height of [...MEASURED_HEIGHTS, undefined]) {
              const run = {
                target: height === undefined ? undefined : target,
                height: height ?? 1080,
              };

              const written = CpuMeasurement.argsOf(
                run,
                CpuMeasurement.CLIP_STREAMS[kind],
                clip,
                1,
              );

              assert.isTrue(Option.isSome(written), `${kind} ${target.codec} at ${String(height)}`);
              assert.deepStrictEqual(
                written,
                CpuMeasurement.argsOf(run, probed, clip, 1),
                `${kind} ${target.codec} at ${String(height)}`,
              );
            }
          }
        }).pipe(Effect.scoped),
      120_000,
    );
  });
});
