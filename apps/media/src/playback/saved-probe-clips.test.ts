import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Context, Duration, Effect, FileSystem, Layer, Option, Path } from "effect";

import { MediaFileId } from "@lar-media/contracts/ids";

import * as MediaTools from "../media/media-tools.ts";
import { HDR10 } from "../testing/colours.ts";
import { writeFakeFfmpeg } from "../testing/fake-ffmpeg.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as Inventory from "./capability-inventory.ts";
import { CLIP_FRAMES, clipFileName, PROBE_CLIPS } from "./probe-clips.ts";
import * as TranscodeCapabilities from "./transcode-capabilities.ts";
import { capabilityKey, ImplId, sdrTarget, type SourceVideo } from "./video-ops.ts";

const hasFfmpeg = await ffmpegAvailable();

const realFfmpeg = process.env["FFMPEG_PATH"] ?? "ffmpeg";

const realFfprobe = process.env["FFPROBE_PATH"] ?? "ffprobe";

/** A Quick Sync stand-in whose libplacebo the probes prove, as on a GPU with Vulkan. */
const withPlacebo = await writeFakeFfmpeg({ withPlacebo: true, logInvocations: true });

const HDR: SourceVideo = {
  codec: "hevc",
  pixelFormat: "yuv420p10le",
  depth: 10,
  colour: HDR10,
  scan: "progressive",
  width: 320,
  height: 240,
};

const HLG: SourceVideo = {
  ...HDR,
  colour: { ...HDR10, signal: "hlg", transfer: "arib-std-b67", mastering: "absent" },
};

const request = (source: SourceVideo): TranscodeCapabilities.Request => ({
  scope: Inventory.sourceScope(MediaFileId.make("film"), 1, 1, 0),
  path: "/nonexistent/film.mkv",
  stream: 0,
  source,
  intent: {
    targets: [sdrTarget("h264")],
    frameRate: 24,
    bounds: { width: 1920, height: 1080 },
    cpuEncodeBounds: { width: 1920, height: 1080 },
    maxBitrate: undefined,
    burn: undefined,
  },
  excluded: new Set(),
});

const PLACEBO_PQ = capabilityKey(ImplId("tonemap.qsv.placebo"), "pq");

const PLACEBO_HLG = capabilityKey(ImplId("tonemap.qsv.placebo"), "hlg");

const CPU_PQ = capabilityKey(ImplId("tonemap.cpu"), "pq");

/** A legacy PQ clip layout: testsrc2 instead of the colour patches. */
const OLD_PQ_ARGS = [
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=320x240:rate=10:duration=1",
  "-vf",
  "format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
  "-c:v",
  "libx265",
  "-preset",
  "ultrafast",
  "-pix_fmt",
  "yuv420p10le",
  "-x265-params",
  "log-level=error:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400",
];

const tools = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({ FFMPEG_PATH: realFfmpeg, FFPROBE_PATH: realFfprobe })),
);

/** A capability service over `ffmpeg` (Quick Sync unless `mode` says otherwise) on `dataDir`. */
const service = (ffmpeg: string, dataDir: string, mode = "qsv") =>
  TranscodeCapabilities.layer.pipe(
    Layer.provide(Layer.succeed(TranscodeCapabilities.ProbeTimeout, Duration.seconds(10))),
    Layer.provide(Layer.succeed(TranscodeCapabilities.NegotiationBudget, Duration.seconds(60))),
    Layer.provideMerge(MediaTools.layer),
    Layer.provide(
      testConfigLayer({
        FFMPEG_PATH: ffmpeg,
        FFPROBE_PATH: realFfprobe,
        DATA_DIR: dataDir,
        HARDWARE_ACCELERATION: mode,
        QSV_DEVICE: "/dev/dri/renderD128",
      }),
    ),
    Layer.fresh,
  );

/** The statuses `keys` have in `capabilities` after it resolves a request for `source`. */
const resolvedStatuses = (
  capabilities: TranscodeCapabilities.Interface,
  source: SourceVideo,
  keys: ReadonlyArray<ReturnType<typeof capabilityKey>>,
) =>
  Effect.gen(function* () {
    yield* capabilities.resolve(request(source));
    const known = yield* capabilities.inventory;

    return keys.map((key) => Inventory.capabilityOf(known, key).status);
  });

/** The first line of `ffmpeg -version`, which names the build in the clips' names. */
const versionOf = Effect.gen(function* () {
  const run = yield* MediaTools.Service;

  return (yield* run.ffmpeg(["-hide_banner", "-version"])).split("\n")[0]?.trim() ?? "";
});

/** How many frames ffprobe decodes from `file`, or none when it cannot read it. */
const framesOf = (file: string) =>
  Effect.gen(function* () {
    const run = yield* MediaTools.Service;

    return yield* run
      .ffprobe([
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-count_frames",
        "-show_entries",
        "stream=nb_read_frames",
        "-of",
        "default=nokey=1:noprint_wrappers=1",
        file,
      ])
      .pipe(
        Effect.map((count) => Option.some(Number(count.trim()))),
        Effect.orElseSucceed(() => Option.none<number>()),
      );
  });

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "media-saved-clips-" });
  const clips = path.join(dataDir, "transcode-probes");

  yield* fs.makeDirectory(clips, { recursive: true });

  return { dataDir, clips };
});

const live = { excludeTestServices: true, timeout: "120 seconds" } as const;

describe.skipIf(!hasFfmpeg)("saved probe clips", () => {
  layer(
    Layer.merge(tools, NodeServices.layer),
    live,
  )((it) => {
    it.effect(
      "removes the clips an earlier version saved at start-up, makes its own, and proves libplacebo on them",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const run = yield* MediaTools.Service;
          const { dataDir, clips } = yield* scratch;

          // What an earlier version left: its PQ clip, a test pattern, under the clip's name alone,
          // its probe's read-back picture beside it, and libplacebo's shader cache under no build's
          // name.
          const leaveLegacyFiles = Effect.gen(function* () {
            yield* run.ffmpeg([
              "-hide_banner",
              "-v",
              "error",
              "-y",
              ...OLD_PQ_ARGS,
              path.join(clips, "hevc-pq.mkv"),
            ]);
            yield* fs.writeFileString(path.join(clips, "readback.raw"), "old");
            yield* fs.writeFileString(path.join(dataDir, "libplacebo-shaders.cache"), "old");
          });

          /**
           * What the folder holds besides clips under this build's recipes, finished or being
           * written: the first service's warmup still makes clips while the second is asked.
           */
          const leftOver = Effect.gen(function* () {
            const names = yield* fs.readDirectory(clips);
            const cache = yield* fs.exists(path.join(dataDir, "libplacebo-shaders.cache"));

            return [
              ...names.filter(
                (name) => !/-[0-9a-f]{16}\.mkv$/.test(name) && !name.endsWith(".part.mkv"),
              ),
              ...(cache ? ["libplacebo-shaders.cache"] : []),
            ];
          });

          yield* leaveLegacyFiles;

          const onGpu = Context.get(
            yield* Layer.build(service(withPlacebo, dataDir)),
            TranscodeCapabilities.Service,
          );

          assert.deepStrictEqual(yield* resolvedStatuses(onGpu, HDR, [PLACEBO_PQ]), ["verified"]);
          assert.deepStrictEqual(yield* leftOver, [], "legacy files are gone");
          assert.include(yield* fs.readDirectory(clips), clipFileName("hevc-pq", yield* versionOf));

          // A CPU-only start reads no clip (the listing settles the CPU's rows) and tidies the
          // folder all the same.
          yield* leaveLegacyFiles;

          const cpuOnly = Context.get(
            yield* Layer.build(service(realFfmpeg, dataDir, "none")),
            TranscodeCapabilities.Service,
          );

          assert.deepStrictEqual(yield* resolvedStatuses(cpuOnly, HDR, [CPU_PQ]), ["verified"]);
          assert.deepStrictEqual(yield* leftOver, [], "legacy files are gone");
        }).pipe(Effect.scoped),
      120_000,
    );

    it.effect(
      "makes a clip again that is empty or cut short under its current name",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const run = yield* MediaTools.Service;
          const { dataDir, clips } = yield* scratch;
          const version = yield* versionOf;
          const pq = path.join(clips, clipFileName("hevc-pq", version));
          const hlg = path.join(clips, clipFileName("hevc-hlg", version));

          // The PQ clip cut to its first half, as a service stopped while writing it in place
          // would leave it, and an empty file under the HLG clip's name.
          yield* run.ffmpeg([
            "-hide_banner",
            "-v",
            "error",
            "-y",
            ...PROBE_CLIPS["hevc-pq"].args,
            pq,
          ]);
          const whole = yield* fs.readFile(pq);

          yield* fs.writeFile(pq, whole.subarray(0, Math.floor(whole.length / 2)));
          yield* fs.writeFile(hlg, new Uint8Array());
          assert.notDeepEqual(yield* framesOf(pq), Option.some(CLIP_FRAMES));

          const capabilities = Context.get(
            yield* Layer.build(service(withPlacebo, dataDir)),
            TranscodeCapabilities.Service,
          );

          assert.deepStrictEqual(
            [
              ...(yield* resolvedStatuses(capabilities, HDR, [PLACEBO_PQ])),
              ...(yield* resolvedStatuses(capabilities, HLG, [PLACEBO_HLG])),
            ],
            ["verified", "verified"],
          );
          assert.deepStrictEqual(yield* framesOf(pq), Option.some(CLIP_FRAMES));
          assert.deepStrictEqual(yield* framesOf(hlg), Option.some(CLIP_FRAMES));
        }).pipe(Effect.scoped),
      120_000,
    );

    it.effect(
      "hands neither of two services starting on one folder at once a clip the other is writing",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { dataDir, clips } = yield* scratch;

          const statuses = yield* Effect.forEach(
            [0, 1],
            () =>
              Effect.gen(function* () {
                const context = yield* Layer.build(service(withPlacebo, dataDir));

                return yield* resolvedStatuses(
                  Context.get(context, TranscodeCapabilities.Service),
                  HDR,
                  [PLACEBO_PQ],
                );
              }),
            { concurrency: 2 },
          );

          assert.deepStrictEqual(statuses, [["verified"], ["verified"]]);

          const version = yield* versionOf;
          const saved = yield* fs.readDirectory(clips);

          assert.deepStrictEqual(
            yield* framesOf(path.join(clips, clipFileName("hevc-pq", version))),
            Option.some(CLIP_FRAMES),
          );
          assert.isTrue(
            saved.every((name) => !name.includes(".part.")),
            `no temporary file is left: ${saved.join(", ")}`,
          );
        }).pipe(Effect.scoped),
      120_000,
    );
  });
});
