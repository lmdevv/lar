import { join } from "node:path";

import { TrackId } from "@lar-media/contracts/ids";
import { Effect, Schema, Stream } from "effect";
import { describe, expect, it } from "vitest";

import * as Files from "./music-files.ts";
import {
  LAR_TEST_TIMEOUT,
  probe,
  runScoped,
  sizeOf,
  temporaryDirectory,
  transcoderWith,
  writeSong,
} from "./testing/music-fixtures.ts";
import { ffprobe } from "./testing/music-songs.ts";
import { decodeMono, sineSegment } from "./testing/sine.ts";
import * as Transcoder from "./transcoder.ts";

const SECONDS = 12;

const opusInput = (source: string, codec: string): Transcoder.TranscodeInput => ({
  trackId: TrackId.make("song"),
  profile: "opus-96",
  source,
  mtimeMs: 1,
  codec,
});

const lengthOf = (path: string) =>
  Effect.promise(() =>
    ffprobe(["-v", "error", "-show_entries", "format=duration", "-of", "json", path]),
  ).pipe(
    Effect.flatMap(
      Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            format: Schema.Struct({ duration: Schema.optionalKey(Schema.FiniteFromString) }),
          }),
        ),
      ),
    ),
    Effect.map(({ format }) => format.duration ?? null),
    Effect.orDie,
  );

const packetsOf = (path: string) =>
  Effect.promise(() =>
    ffprobe([
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_packets",
      "-show_data_hash",
      "md5",
      "-show_entries",
      "packet=data_hash",
      "-of",
      "csv=p=0",
      path,
    ]),
  );

const save = (path: string, bytes: Stream.Stream<Uint8Array, Transcoder.TranscodeError>) =>
  Stream.runCollect(bytes).pipe(
    Effect.flatMap((chunks) => Files.writeFileAtomic(path, Buffer.concat(chunks), "test")),
  );

const rms = (samples: Float32Array): number =>
  Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);

describe("Opus transcodes", { timeout: LAR_TEST_TIMEOUT }, () => {
  it("streams WebM without a length while it encodes, then keeps a file with one", () =>
    runScoped(
      Effect.gen(function* () {
        const scratch = yield* temporaryDirectory("opus");
        const dataDir = yield* temporaryDirectory("data");
        const source = join(scratch, "song.flac");

        // A tag ffmpeg would write as the length of a stream it has not finished.
        yield* Effect.promise(() =>
          writeSong(source, { seconds: SECONDS, tags: { DURATION: "00:09:00.000" } }),
        );

        const transcoder = yield* transcoderWith(dataDir);
        const live = join(scratch, "live.webm");

        const finished = yield* Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* transcoder.open(opusInput(source, "flac"));

            if (!Transcoder.Opened.$is("Live")(opened)) throw new Error("Expected a live stream");
            yield* save(live, opened.bytes);

            return yield* opened.finished;
          }),
        );

        expect(yield* lengthOf(live)).toBeNull();
        expect(yield* lengthOf(finished.path)).toBeCloseTo(SECONDS, 1);
        expect(finished.path).toBe(join(dataDir, "cache", "music", "opus-96", "song-1.webm"));
        expect(yield* packetsOf(live)).toBe(yield* packetsOf(finished.path));

        const file = Buffer.from(yield* Files.readWholeFile(finished.path));
        const cues = file.indexOf(Buffer.from([0x1c, 0x53, 0xbb, 0x6b]), 200);

        // The seek index comes before the first audio, so a player seeks without the file's end.
        expect(cues).toBeGreaterThan(0);
        expect(cues).toBeLessThan(file.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75])));
      }),
    ));

  it.each([
    ["44.1 kHz", 44_100, []],
    ["48 kHz", 48_000, []],
    ["96 kHz", 96_000, []],
    ["192 kHz", 192_000, []],
    ["stereo", 44_100, ["-ac", "2"]],
  ] as const)("keeps the length and level of a %s source", (_name, sampleRate, channels) =>
    runScoped(
      Effect.gen(function* () {
        const scratch = yield* temporaryDirectory("opus");
        const source = join(scratch, "song.flac");

        // ffmpeg's sine is mono.
        yield* Effect.promise(() =>
          writeSong(source, { seconds: 3, sampleRate, encode: ["-c:a", "flac", ...channels] }),
        );

        const transcoder = yield* transcoderWith(yield* temporaryDirectory("data"));
        const { path } = yield* transcoder.transcode(opusInput(source, "flac"));
        const probed = yield* probe(path);

        expect(probed.streams).toMatchObject([
          { codec_name: "opus", sample_rate: "48000", channels: 2 },
        ]);

        const decoded = yield* decodeMono(path, scratch);

        expect(decoded.length / 48_000).toBeCloseTo(3, 2);
        expect(rms(decoded) / rms(yield* decodeMono(source, scratch))).toBeCloseTo(1, 1);
      }),
    ),
  );

  it("copies the packets of an Opus source that fits, and encodes one that does not", () =>
    runScoped(
      Effect.gen(function* () {
        const scratch = yield* temporaryDirectory("opus");
        const source = join(scratch, "song.opus");

        yield* Effect.promise(() =>
          writeSong(source, { seconds: 3, encode: ["-c:a", "libopus", "-b:a", "64k"] }),
        );

        const small = yield* transcoderWith(yield* temporaryDirectory("data"));
        const copied = yield* small.transcode({ ...opusInput(source, "opus"), bitrate: 90_000 });

        expect((yield* probe(copied.path)).format.format_name).toContain("webm");
        expect(yield* packetsOf(copied.path)).toBe(yield* packetsOf(source));
        expect(yield* lengthOf(copied.path)).toBeCloseTo(3, 1);

        const large = yield* transcoderWith(yield* temporaryDirectory("data"));
        const encoded = yield* large.transcode({ ...opusInput(source, "opus"), bitrate: 160_000 });

        expect(yield* packetsOf(encoded.path)).not.toBe(yield* packetsOf(source));
      }),
    ));

  it.each([
    ["wma", "wmav2", "48k"],
    ["mp3", "libmp3lame", "64k"],
  ])("encodes a small %s song to no more bytes than it has", (extension, encoder, rate) =>
    runScoped(
      Effect.gen(function* () {
        const scratch = yield* temporaryDirectory("opus");
        const source = join(scratch, `song.${extension}`);

        yield* Effect.promise(() =>
          writeSong(source, { seconds: SECONDS, encode: ["-c:a", encoder, "-b:a", rate] }),
        );

        const bytes = yield* Effect.promise(() => sizeOf(source));
        const transcoder = yield* transcoderWith(yield* temporaryDirectory("data"));

        const { path } = yield* transcoder.transcode({
          ...opusInput(source, extension),
          bitrate: (bytes * 8) / SECONDS,
        });

        expect(yield* Effect.promise(() => sizeOf(path))).toBeLessThanOrEqual(bytes);
      }),
    ),
  );

  it("holds a pure tone, which Opus would spend most on, near 96 kbps", () =>
    runScoped(
      Effect.gen(function* () {
        const scratch = yield* temporaryDirectory("opus");
        const source = join(scratch, "song.flac");

        yield* Effect.promise(() => writeSong(source, { seconds: SECONDS }));

        const transcoder = yield* transcoderWith(yield* temporaryDirectory("data"));
        const { path } = yield* transcoder.transcode(opusInput(source, "flac"));
        const bytes = yield* Effect.promise(() => sizeOf(path));

        expect((bytes * 8) / SECONDS).toBeLessThan(105_000);
      }),
    ));

  it("starts an offset at the asked place with no delay left to trim, and is empty past the end", () =>
    runScoped(
      Effect.gen(function* () {
        const scratch = yield* temporaryDirectory("opus");
        const source = yield* sineSegment(scratch, "song", "flac", 0, 48_000 * 10);
        const transcoder = yield* transcoderWith(yield* temporaryDirectory("data"));
        const input = opusInput(source, "flac");
        const opened = yield* transcoder.openAt(input, 7311);
        const startSamples = 7311 * 48;

        expect(opened).toMatchObject({ startSamples, primingSamples: 0, sampleRate: 48_000 });

        const output = join(scratch, "offset.webm");

        yield* save(output, opened.bytes);
        expect(yield* lengthOf(output)).toBeNull();

        const decoded = yield* decodeMono(output, scratch);
        const song = yield* decodeMono(source, scratch);
        // Past the encoder's first frames, which settle.
        const at = 4800;
        const heard = decoded.slice(at, at + 48_000);

        const difference = heard.map(
          (sample, index) => sample - (song[startSamples + at + index] ?? 0),
        );

        expect(decoded.length).toBe(48_000 * 10 - startSamples);
        expect(rms(difference)).toBeLessThan(0.02);

        const past = yield* transcoder.openAt(input, 15_000);

        expect(yield* Stream.runCollect(past.bytes)).toEqual([]);
      }),
    ));
});
