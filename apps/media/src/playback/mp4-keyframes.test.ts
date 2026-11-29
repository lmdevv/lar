import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Duration, Effect, FileSystem, Layer, Option, Path } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { readMp4Keyframes } from "./mp4-keyframes.ts";

const hasFfmpeg = await ffmpegAvailable();

const toolsLayer = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({})),
  Layer.provideMerge(NodeServices.layer),
);

const encode = Effect.fn(function* (name: string, options: ReadonlyArray<string>) {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-mp4-" });
  const output = path.join(folder, name);

  yield* tools.ffmpeg(
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=25:duration=10",
      "-c:v",
      "libx264",
      "-g",
      "37",
      ...options,
      output,
    ],
    { timeout: Duration.minutes(1) },
  );

  return output;
});

/** `source` copied with `cut` (`-ss`, `-t`) as `name`: a trim, the way `-c copy` writes one. */
const trimmed = Effect.fn(function* (source: string, name: string, cut: ReadonlyArray<string>) {
  const tools = yield* MediaTools.Service;
  const path = yield* Path.Path;
  const output = path.join(path.dirname(source), name);

  yield* tools.ffmpeg([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    ...cut,
    "-i",
    source,
    "-c",
    "copy",
    output,
  ]);

  return output;
});

/** Whether ffmpeg's demuxer marks any of `file`'s video packets discarded. */
const discards = Effect.fn(function* (file: string) {
  const tools = yield* MediaTools.Service;

  const csv = yield* tools.ffprobe([
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=flags",
    "-of",
    "csv=p=0",
    file,
  ]);

  return csv.includes("D");
});

const scanned = Effect.fn(function* (file: string) {
  const tools = yield* MediaTools.Service;

  const csv = yield* tools.ffprobe([
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=pts_time,flags",
    "-of",
    "csv=p=0",
    file,
  ]);

  return csv
    .split("\n")
    .map((line) => line.split(","))
    .filter(([time, flags]) => time !== undefined && (flags ?? "").startsWith("K"))
    .map(([time]) => Number(time))
    .toSorted((left, right) => left - right);
});

const indexed = Effect.fn(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file);

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file);

      return yield* readMp4Keyframes(
        (position, length) =>
          handle
            .readAlloc(length, { position: BigInt(position) })
            .pipe(Effect.map((bytes) => Option.getOrElse(bytes, () => new Uint8Array(0)))),
        Number(info.size),
      );
    }),
  );
});

describe.skipIf(!hasFfmpeg)("MP4 keyframe index", () => {
  layer(toolsLayer)((it) => {
    for (const [name, options] of [
      ["bframes.mp4", ["-preset", "veryfast", "-bf", "3"]],
      ["faststart.mp4", ["-preset", "veryfast", "-movflags", "+faststart"]],
      ["plain.mp4", ["-preset", "ultrafast"]],
      ["quicktime.mov", ["-preset", "veryfast"]],
    ] as const) {
      it.effect(
        `matches a packet scan for ${name}`,
        () =>
          Effect.gen(function* () {
            const file = yield* encode(name, options);
            const expected = yield* scanned(file);
            const actual = yield* indexed(file);

            assert.isTrue(Option.isSome(actual), file);
            assert.strictEqual(Option.getOrThrow(actual).times.length, expected.length, file);

            for (const [index, time] of Option.getOrThrow(actual).times.entries()) {
              assert.approximately(time, expected[index] ?? Number.NaN, 0.002, file);
            }
          }),
        60_000,
      );
    }

    it.effect(
      "says a trim's edit list hides the pictures before its cut, as ffmpeg marks them, and times keyframes as ffmpeg does",
      () =>
        Effect.gen(function* () {
          // 25 fps, a keyframe every 1.48 s: 3.0 s and 3.02 s cut after the one at 2.96 s, on a
          // frame boundary and between two frames; -t alone trims the end only.
          const source = yield* encode("source.mp4", ["-preset", "veryfast", "-bf", "3"]);
          const hides: Record<string, boolean> = {};

          for (const [name, cut] of [
            ["on-frame.mp4", ["-ss", "3.0"]],
            ["off-frame.mp4", ["-ss", "3.02"]],
            ["both-ends.mp4", ["-ss", "3.02", "-t", "4.01"]],
            ["end.mp4", ["-t", "5.02"]],
            ["untrimmed.mp4", []],
          ] as const) {
            const file = yield* trimmed(source, name, cut);
            const actual = Option.getOrThrow(yield* indexed(file));
            const expected = yield* scanned(file);

            assert.strictEqual(actual.hidesPictures, yield* discards(file), name);
            assert.strictEqual(actual.times.length, expected.length, name);

            for (const [index, time] of actual.times.entries()) {
              assert.approximately(time, expected[index] ?? Number.NaN, 0.002, name);
            }

            hides[name] = actual.hidesPictures;
          }

          assert.deepStrictEqual(hides, {
            "on-frame.mp4": true,
            "off-frame.mp4": true,
            "both-ends.mp4": true,
            "end.mp4": false,
            "untrimmed.mp4": false,
          });
        }),
      60_000,
    );

    it.effect("leaves fragmented MP4 and files that are not MP4 to the packet scan", () =>
      Effect.gen(function* () {
        const fragmented = yield* encode("fragmented.mp4", [
          "-preset",
          "ultrafast",
          "-movflags",
          "+frag_keyframe+empty_moov",
        ]);

        const matroska = yield* encode("not-mp4.mkv", ["-preset", "ultrafast"]);

        assert.isTrue(Option.isNone(yield* indexed(fragmented)));
        assert.isTrue(Option.isNone(yield* indexed(matroska)));
      }),
    );

    it.effect("leaves a corrupt sample table to the packet scan instead of failing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = yield* encode("corrupt.mp4", ["-preset", "ultrafast"]);
        const bytes = yield* fs.readFile(file);
        const stts = Buffer.from(bytes).indexOf("stts");

        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

        view.setUint32(stts + 8, 0xff_ff_ff_f0);
        view.setUint32(stts + 12, 0xff_ff_ff_f0);
        yield* fs.writeFile(file, bytes);

        assert.isTrue(Option.isNone(yield* indexed(file)));
      }),
    );
  });
});
