import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { hidesLeadingPictures, readMatroskaKeyframes } from "./matroska-cues.ts";

const hasFfmpeg = await ffmpegAvailable();

const toolsLayer = MediaTools.layer.pipe(
  Layer.provide(testConfigLayer({})),
  Layer.provideMerge(NodeServices.layer),
);

const QUIET = ["-hide_banner", "-nostdin", "-v", "error", "-y"];

/**
 * Whether the Matroska file at `file` hides leading pictures, and how many reads and bytes the
 * walk of its first group took beside the index's own.
 */
const walked = Effect.fn(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file);
      const spent = { reads: 0, bytes: 0 };

      const read = (position: number, length: number) =>
        handle.readAlloc(length, { position: BigInt(position) }).pipe(
          Effect.map((bytes) => Option.getOrElse(bytes, () => new Uint8Array(0))),
          Effect.tap((bytes) =>
            Effect.sync(() => {
              spent.reads += 1;
              spent.bytes += bytes.length;
            }),
          ),
        );

      const index = Option.getOrThrow(yield* readMatroskaKeyframes(read));
      const start = index.start;

      assert.isDefined(start, file);
      spent.reads = 0;
      spent.bytes = 0;

      const hides = yield* hidesLeadingPictures(read, start);

      return { hides, ...spent };
    }),
  );
});

/**
 * Whether ffmpeg's demuxer reads a picture with no time after the first keyframe among the first
 * 64 packets of the video in `file`: the pictures a copy cannot hide.
 */
const ffmpegHides = Effect.fn(function* (file: string) {
  const tools = yield* MediaTools.Service;

  const csv = yield* tools.ffprobe([
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-read_intervals",
    "%+#64",
    "-show_entries",
    "packet=pts_time,flags",
    "-of",
    "csv=p=0",
    file,
  ]);

  const packets = csv
    .split("\n")
    .map((line) => line.trim().split(","))
    .filter(([time]) => time !== undefined && time !== "");

  const key = packets.findIndex(([, flags]) => flags?.startsWith("K") === true);

  return key >= 0 && packets.slice(key + 1).some(([time]) => time === "N/A");
});

describe.skipIf(!hasFfmpeg)("Matroska keyframe index", () => {
  layer(toolsLayer)((it) => {
    it.effect(
      "says which trims time their open GOP's leading pictures before 0, from no more than one read past the bytes the index read",
      () =>
        Effect.gen(function* () {
          const tools = yield* MediaTools.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-matroska-" });
          const source = path.join(folder, "source.mp4");
          const film = path.join(folder, "film.mkv");
          const trim = path.join(folder, "trim.mp4");

          // libx265's open GOPs: each keyframe's leading pictures follow it but are shown before
          // it. The film is coded near losslessly, so its keyframe alone outgrows a read.
          yield* tools.ffmpeg([
            ...QUIET,
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=640x360:rate=24:duration=6",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=6",
            "-c:v",
            "libx265",
            "-preset",
            "ultrafast",
            "-x265-params",
            "log-level=error:keyint=48:min-keyint=48:scenecut=0:open-gop=1",
            "-c:a",
            "aac",
            source,
          ]);
          yield* tools.ffmpeg([
            ...QUIET,
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=1280x720:rate=24:duration=4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=4",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-qp",
            "0",
            "-c:a",
            "aac",
            film,
          ]);
          yield* tools.ffmpeg([...QUIET, "-ss", "2.52", "-i", source, "-c", "copy", trim]);

          const files = new Map([["film", film]]);

          for (const [name, input, options] of [
            ["video only", source, ["-ss", "2.52", "-map", "0:v"]],
            ["with sound", source, ["-ss", "2.52"]],
            ["remuxed MP4 trim", trim, []],
          ] as const) {
            const file = path.join(folder, `${name}.mkv`);
            const seek = options.slice(0, 2).includes("-ss") ? options.slice(0, 2) : [];

            yield* tools.ffmpeg([
              ...QUIET,
              ...seek,
              "-i",
              input,
              ...options.slice(seek.length),
              "-c",
              "copy",
              file,
            ]);
            files.set(name, file);
          }

          const read = new Map<
            string,
            { readonly hides: boolean; readonly ffmpeg: boolean; readonly cheap: boolean }
          >();

          for (const [name, file] of files) {
            const { hides, reads, bytes } = yield* walked(file);

            read.set(name, {
              hides,
              ffmpeg: yield* ffmpegHides(file),
              cheap: reads <= 1 && bytes <= 8 * 1024,
            });
          }

          // A trim with sound starts the file at its leading pictures, timed from 0; video alone
          // keeps times before 0. ffmpeg 9 remuxes an MP4 trim with the pictures before its edit
          // timed before 0, and 7.1 times every picture it writes from 0: either way, the walk
          // reads what ffmpeg's demuxer reads.
          const remuxed = read.get("remuxed MP4 trim")?.ffmpeg ?? false;

          assert.deepStrictEqual(Object.fromEntries(read), {
            film: { hides: false, ffmpeg: false, cheap: true },
            "video only": { hides: true, ffmpeg: true, cheap: true },
            "with sound": { hides: false, ffmpeg: false, cheap: true },
            "remuxed MP4 trim": { hides: remuxed, ffmpeg: remuxed, cheap: true },
          });
        }),
      60_000,
    );
  });
});
