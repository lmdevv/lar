import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Path, Result } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { PROBE_CLIPS, readbackVerdict } from "./probe-clips.ts";
import { probeFor } from "./video-pipeline.ts";
import { probeCommandArgs, renderVideo } from "./video-render.ts";
import { capabilityKey, type ClipName, ImplId } from "./video-ops.ts";

const hasFfmpeg = await ffmpegAvailable();

type Rgb = readonly [number, number, number];

/** A 320x240 rgb24 picture of the HDR clips' eight patches, `colours` in reading order. */
const patches = (colours: ReadonlyArray<Rgb>): Uint8Array => {
  const rgb = new Uint8Array(320 * 240 * 3);

  for (let y = 0; y < 240; y += 1) {
    for (let x = 0; x < 320; x += 1) {
      const [r, g, b] = colours[(y < 120 ? 0 : 4) + Math.floor(x / 80)] ?? [0, 0, 0];

      rgb.set([r, g, b], (y * 320 + x) * 3);
    }
  }

  return rgb;
};

/** The CPU's Hable picture of the PQ clip on ffmpeg 9, patch by patch. */
const HABLE_PQ: ReadonlyArray<Rgb> = [
  [0, 207, 226],
  [244, 0, 214],
  [245, 0, 0],
  [231, 176, 0],
  [0, 200, 0],
  [0, 214, 227],
  [0, 203, 0],
  [153, 152, 155],
];

/** libplacebo 7.349's BT.2390 picture of the PQ and HLG clips, Debian's under the image's ffmpeg 7.1. */
const PLACEBO_349: Readonly<Record<"hevc-pq" | "hevc-hlg", ReadonlyArray<Rgb>>> = {
  "hevc-pq": [
    [0, 242, 254],
    [254, 0, 251],
    [254, 0, 1],
    [254, 235, 0],
    [0, 253, 0],
    [0, 246, 254],
    [0, 253, 0],
    [171, 171, 173],
  ],
  "hevc-hlg": [
    [0, 183, 192],
    [208, 43, 196],
    [209, 26, 37],
    [200, 180, 10],
    [0, 172, 25],
    [0, 186, 191],
    [94, 176, 8],
    [142, 142, 143],
  ],
};

describe("a tone map's picture read back", () => {
  it("passes the tone map's own picture of its clip, within 4 codes a channel", () => {
    const near = HABLE_PQ.map(([r, g, b]): Rgb => [Math.max(0, r - 3), g, Math.min(255, b + 3)]);

    assert.isTrue(readbackVerdict("picture-hable", patches(HABLE_PQ), "hevc-pq").passed);
    assert.isTrue(readbackVerdict("picture-hable", patches(near), "hevc-pq").passed);
  });

  it("passes libplacebo's picture on either version it ships in, and not as the CPU's", () => {
    for (const clip of ["hevc-pq", "hevc-hlg"] as const) {
      const placebo = patches(PLACEBO_349[clip]);

      assert.isTrue(readbackVerdict("picture-bt2390", placebo, clip).passed, clip);
      assert.isFalse(readbackVerdict("picture-hable", placebo, clip).passed, clip);
    }
  });

  it("fails another tone map's picture, another clip's, a moved patch, and blank or gray frames", () => {
    // One patch 9 codes off, as a BT.709 matrix read for BT.2020's moves the HLG clip's cyan.
    const moved = HABLE_PQ.map(([r, g, b], index): Rgb =>
      index === 0 ? [r, g - 9, b] : [r, g, b],
    );

    const gray = HABLE_PQ.map(([r, g, b]): Rgb => {
      const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);

      return [y, y, y];
    });

    for (const [name, readback, picture, clip] of [
      ["libplacebo's expected", "picture-bt2390", patches(HABLE_PQ), "hevc-pq"],
      ["the HLG clip's expected", "picture-hable", patches(HABLE_PQ), "hevc-hlg"],
      ["a moved patch", "picture-hable", patches(moved), "hevc-pq"],
      ["a gray picture", "picture-hable", patches(gray), "hevc-pq"],
      ["solid green", "picture-hable", patches(HABLE_PQ.map((): Rgb => [0, 163, 0])), "hevc-pq"],
      ["black", "picture-hable", new Uint8Array(320 * 240 * 3), "hevc-pq"],
      ["a clip with no expected picture", "picture-hable", patches(HABLE_PQ), "hevc-8"],
    ] as const) {
      assert.isFalse(readbackVerdict(readback, picture, clip).passed, name);
    }

    assert.isFalse(readbackVerdict("picture-hable", new Uint8Array(320 * 240), "hevc-pq").passed);
    assert.isFalse(readbackVerdict("picture-hable", patches(HABLE_PQ)).passed, "no clip named");
  });
});

const tools = MediaTools.layer.pipe(
  Layer.provide(
    testConfigLayer({
      FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
      FFPROBE_PATH: process.env["FFPROBE_PATH"] ?? "ffprobe",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

/**
 * The ways a tone map can read or write the wrong colour, each as filters around the CPU tone
 * map's own: the source read with BT.709's or BT.601's matrix, or BT.709's primaries, or an SDR
 * transfer, and the output written with BT.601's matrix under BT.709's tag.
 */
const WRONG: ReadonlyArray<readonly [name: string, before: string, after: string]> = [
  ["matrix read as BT.709", "setparams=colorspace=bt709,", ""],
  ["matrix read as BT.601", "setparams=colorspace=smpte170m,", ""],
  ["primaries read as BT.709", "setparams=color_primaries=bt709,", ""],
  ["transfer read as SDR", "setparams=color_trc=bt709,", ""],
  // The row's frames leave as R'G'B'; the encode's conversion to YUV is where a matrix is written.
  [
    "output written in BT.601",
    "",
    ",format=yuv420p,zscale=m=470bg:r=tv,setparams=colorspace=bt709",
  ],
];

describe.skipIf(!hasFfmpeg)("the CPU tone map's probe", () => {
  layer(tools, { excludeTestServices: true })((scoped) => {
    scoped.effect(
      "passes the PQ and HLG clips mapped right, and fails each of them read or written wrong",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const run = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped();

          for (const [clip, variant] of [
            ["hevc-pq", "pq"],
            ["hevc-hlg", "hlg"],
          ] as const satisfies ReadonlyArray<readonly [ClipName, string]>) {
            const file = path.join(root, `${clip}.mkv`);
            const readback = path.join(root, `${clip}.rgb`);

            yield* run.ffmpeg([
              "-hide_banner",
              "-v",
              "error",
              "-y",
              ...PROBE_CLIPS[clip].args,
              file,
            ]);

            const plan = probeFor(capabilityKey(ImplId("tonemap.cpu"), variant), {
              domains: [],
              verified: new Set([capabilityKey(ImplId("decode.cpu"), "hevc/yuv420p10le")]),
              excluded: new Set(),
            });

            if (plan === undefined || Result.isFailure(plan)) {
              assert.fail(`the CPU tone map has no ${variant} probe`);
            }

            assert.strictEqual(plan.success.readback, "picture-hable");

            yield* run.ffmpeg(
              probeCommandArgs(plan.success.pipeline, plan.success.input, file, 0, {
                files: {},
                readback: { path: readback, pixelFormat: "rgb24" },
              }),
            );

            const right = readbackVerdict("picture-hable", yield* fs.readFile(readback), clip);

            assert.isTrue(right.passed, `${variant}: ${right.detail}`);

            const graph =
              renderVideo(plan.success.pipeline, {
                input: 0,
                stream: 0,
                trimPicture: undefined,
                trimSubtitle: undefined,
                files: {},
              }).graph?.text ?? "";

            for (const [name, before, after] of WRONG) {
              yield* run.ffmpeg([
                "-hide_banner",
                "-v",
                "error",
                "-y",
                "-i",
                file,
                "-vf",
                `${before}${graph}${after},format=yuv420p`,
                "-frames:v",
                "1",
                "-pix_fmt",
                "rgb24",
                "-f",
                "rawvideo",
                readback,
              ]);

              const wrong = readbackVerdict("picture-hable", yield* fs.readFile(readback), clip);

              assert.isFalse(wrong.passed, `${variant}, ${name}: ${wrong.detail}`);
            }
          }
        }).pipe(Effect.scoped),
      120_000,
    );
  });
});
