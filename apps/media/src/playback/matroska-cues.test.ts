import { NodeServices } from "@effect/platform-node";
import { assert, describe, it as test, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { hasLinearChapters, hidesLeadingPictures, readMatroskaKeyframes } from "./matroska-cues.ts";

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

/** The bytes `hex` spells. */
const hexBytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));

const joined = (...parts: ReadonlyArray<Uint8Array>) => Uint8Array.from(Buffer.concat(parts));

/** An eight-byte EBML size field holding `size`, which may say more than the element holds. */
const sizeField = (size: number) => {
  const field = new Uint8Array(8);
  let rest = size;

  field[0] = 0x01;

  for (let index = 7; index >= 1; index -= 1) {
    field[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }

  return field;
};

/** An element with the ID `id` around `body`, its size field saying `size`. */
const element = (id: string, body: Uint8Array, size = body.length) =>
  joined(hexBytes(id), sizeField(size), body);

test("trusts one complete, unordered edition with no links to other segments", () => {
  const table = (...editions: ReadonlyArray<Uint8Array>) =>
    joined(
      element("1a45dfa3", new Uint8Array()),
      element("18538067", element("1043a770", joined(...editions))),
    );

  const start = element("91", Uint8Array.of(0));
  const chapter = element("b6", start);
  const local = element("45b9", joined(element("45dd", Uint8Array.of(0)), chapter));
  const linked = element("b6", joined(start, element("6e67", new Uint8Array(16))));

  assert.isTrue(hasLinearChapters(table(local), 1));
  assert.isFalse(hasLinearChapters(table(local), 2));
  assert.isFalse(hasLinearChapters(table(local, local), 1));
  assert.isFalse(hasLinearChapters(table(element("45b9", linked)), 1));
  assert.isFalse(hasLinearChapters(table(local).subarray(0, -1), 1));
  assert.isFalse(hasLinearChapters(table(element("45b9", joined(chapter, hexBytes("45dd")))), 1));
});

/** The head of a block: `track`, `time` from its cluster, and the keyframe flag. */
const blockHead = (track: number, time: number, keyframe: boolean) => {
  const head = new Uint8Array(4);

  head[0] = 0x80 | track;
  new DataView(head.buffer).setInt16(1, time);
  head[3] = keyframe ? 0x80 : 0;

  return head;
};

const simpleBlock = (track: number, time: number, keyframe: boolean, payload = 16) =>
  element("a3", joined(blockHead(track, time, keyframe), new Uint8Array(payload)));

const timestamp = (body = Uint8Array.of(0), size = body.length) => element("e7", body, size);

/** `count` empty Void elements. */
const voids = (count: number) =>
  joined(...Array.from({ length: count }, () => Uint8Array.of(0xec, 0x80)));

/** A first cluster, alone in its file: a keyframe at 0, then `rest`. */
const cluster = (head: Uint8Array, ...rest: ReadonlyArray<Uint8Array>) =>
  element("1f43b675", joined(head, simpleBlock(1, 0, true), ...rest));

/** A video-only trim's leading picture, timed before its keyframe at 0. */
const leading = simpleBlock(1, -40, false);

/**
 * The walk of the cluster `bytes` holds, each read answered after the event loop turns, as a
 * file's is: what it says, how long it took, the longest the event loop went without running a
 * 5 ms timer meanwhile, and the bytes it read past the head and its largest read.
 */
const walkedWhole = Effect.fn(function* (bytes: Uint8Array) {
  const used = { bytes: 0, largest: 0 };
  const ticks = { last: performance.now(), worst: 0 };

  const read = (position: number, length: number) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        }),
    ).pipe(
      Effect.map(() => {
        const slice = bytes.slice(position, position + length);

        used.bytes += slice.length;
        used.largest = Math.max(used.largest, length);

        return slice;
      }),
    );

  const started = performance.now();

  const hides = yield* Effect.acquireUseRelease(
    Effect.sync(() =>
      setInterval(() => {
        const now = performance.now();

        ticks.worst = Math.max(ticks.worst, now - ticks.last);
        ticks.last = now;
      }, 5),
    ),
    () => hidesLeadingPictures(read, { cluster: 0, track: 1, head: bytes.subarray(0, 64 * 1024) }),
    (timer) => Effect.sync(() => clearInterval(timer)),
  );

  const ended = performance.now();

  return {
    hides,
    elapsed: ended - started,
    stalled: Math.max(ticks.worst, ended - ticks.last),
    ...used,
  };
});

describe("the walk of a damaged first cluster", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect(
      "answers nothing hidden within its time bound, whatever a size field says, and never holds the event loop",
      () =>
        Effect.gen(function* () {
          const files = new Map([
            ["a trim's leading picture", cluster(timestamp(), leading)],
            ["a timestamp of 9 bytes", cluster(timestamp(new Uint8Array(9)), leading)],
            ["a timestamp sized 2^30", cluster(timestamp(Uint8Array.of(0), 2 ** 30), leading)],
            ["a timestamp sized 2^33", cluster(timestamp(Uint8Array.of(0), 2 ** 33), leading)],
            [
              "a group of 3,000 empty elements before its block",
              cluster(
                timestamp(),
                element("a0", joined(voids(3000), element("a1", blockHead(1, -40, false)))),
              ),
            ],
            [
              "3,000 empty elements before the leading picture",
              cluster(timestamp(), voids(3000), leading),
            ],
            [
              "600 blocks of 9 KiB before the leading picture",
              cluster(
                timestamp(),
                ...Array.from({ length: 600 }, () => simpleBlock(2, 0, true, 9 * 1024)),
                leading,
              ),
            ],
            ["a group sized 2^50", cluster(timestamp(), element("a0", new Uint8Array(), 2 ** 50))],
          ]);

          const read = new Map<string, { readonly hides: boolean; readonly bounded: boolean }>();

          for (const [name, bytes] of files) {
            const walk = yield* walkedWhole(bytes);

            // The keyframe index gives the walk 500 ms; past the head it reads at most 4 MiB, in
            // reads of 8 KiB.
            read.set(name, {
              hides: walk.hides,
              bounded:
                walk.elapsed < 500 &&
                walk.stalled < 500 &&
                walk.bytes <= 4 * 1024 * 1024 &&
                walk.largest <= 8 * 1024,
            });
          }

          assert.deepStrictEqual(Object.fromEntries(read), {
            "a trim's leading picture": { hides: true, bounded: true },
            "a timestamp of 9 bytes": { hides: false, bounded: true },
            "a timestamp sized 2^30": { hides: false, bounded: true },
            "a timestamp sized 2^33": { hides: false, bounded: true },
            "a group of 3,000 empty elements before its block": { hides: false, bounded: true },
            "3,000 empty elements before the leading picture": { hides: false, bounded: true },
            "600 blocks of 9 KiB before the leading picture": { hides: false, bounded: true },
            "a group sized 2^50": { hides: false, bounded: true },
          });
        }),
      30_000,
    );
  });
});
