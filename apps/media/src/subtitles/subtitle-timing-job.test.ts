/** The timing job over real files, ffmpeg, and the real converter, with the core stood in for. */
import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { MediaFileId } from "@lar-media/contracts/ids";
import type { SubtitleTiming } from "@lar-media/contracts/models/catalog";
import { Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import { Duration, Effect, FileSystem, Layer, Path, Ref, Schema, type Types } from "effect";

import * as DiskCache from "../disk-cache.ts";
import type { MediaProbe } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import { modifiedAtMs } from "../platform/file-info.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import type { ResolvedMediaFile } from "../playback/file-resolver.ts";
import type { Line } from "../sync/timing-fit.ts";
import { makeFakeCore, reply } from "../testing/fake-core.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { conversation, writeSpokenWav } from "../testing/spoken-audio.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as SubtitleTimingJob from "./subtitle-timing-job.ts";
import * as SubtitleTracks from "./subtitle-tracks.ts";

const hasFfmpeg = await ffmpegAvailable();

const FILE = MediaFileId.make("film");

const LEASE = Schema.decodeSync(Lease)({ jobId: "job-1", attempt: 1 });

const SPOKEN = conversation(1, 150);

const SECONDS = Math.ceil((SPOKEN.at(-1)?.endMs ?? 0) / 1000) + 5;

const stamp = (ms: number): string => {
  const time = new Date(Math.max(0, Math.round(ms))).toISOString().slice(11, 23);

  return time.replace(".", ",");
};

/** An SRT file whose dialogue is `lines`, moved by `move`, with one sound description. */
const srtOf = (lines: ReadonlyArray<Line>, move: (ms: number) => number, sound = ""): string =>
  [
    ...lines.map(
      ({ startMs, endMs }) =>
        `${stamp(move(startMs))} --> ${stamp(move(endMs))}\nThis is what they say here\n`,
    ),
    ...(sound === "" ? [] : [`${sound}\n[door creaks]\n`]),
  ]
    .map((cue, index) => `${String(index + 1)}\n${cue}`)
    .join("\n");

type Recorded = Types.Simplify<(typeof serverFunctions.recordSubtitleTiming.args.Type)["result"]>;

/** Runs the job for the sidecar holding `subtitle` beside a film, and answers what it recorded. */
const timed = Effect.fnUntraced(function* (options: {
  readonly subtitle: string;
  /** A text track inside the film; the film is silent when it has one. */
  readonly inside?: string;
  readonly revision?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-timing-" });
  const wav = path.join(folder, "voice.wav");
  const film = path.join(folder, "Film (2020).mkv");
  const sidecar = path.join(folder, "Film (2020).en.srt");

  yield* fs.writeFileString(sidecar, options.subtitle);
  yield* Effect.promise(() =>
    writeSpokenWav(wav, options.inside === undefined ? SPOKEN : [], SECONDS),
  );

  const config = testConfigLayer({
    DATA_DIR: path.join(folder, "data"),
    LIBRARY_ROOTS: folder,
  });

  const probe: MediaProbe = {
    container: "mkv",
    formatName: "matroska,webm",
    durationSeconds: SECONDS,
    startSeconds: 0,
    audio: [{ index: 0, codec: "flac", channels: 2, default: true }],
    subtitles:
      options.inside === undefined
        ? []
        : [
            {
              index: 1,
              codec: "subrip",
              kind: "text",
              forced: false,
              default: false,
              hearingImpaired: false,
            },
          ],
    chapters: [],
  };

  const services = yield* Layer.build(
    SubtitleTracks.layer.pipe(
      Layer.provideMerge(DiskCache.layer),
      Layer.provideMerge(MediaTools.layer),
      Layer.provideMerge(config),
      Layer.provideMerge(NodeServices.layer),
    ),
  );

  return yield* Effect.gen(function* () {
    const tools = yield* MediaTools.Service;
    const inside = path.join(folder, "inside.srt");

    yield* fs.writeFileString(inside, options.inside ?? "");
    yield* tools.ffmpeg(
      [
        ["-nostdin", "-v", "error", "-i", wav],
        options.inside === undefined
          ? []
          : ["-i", inside, "-map", "0:a", "-map", "1:s", "-c:s", "srt"],
        ["-c:a", "flac", film],
      ].flat(),
      { timeout: Duration.minutes(1) },
    );

    const info = yield* fs.stat(film);
    const sizeBytes = Number(info.size);
    const modifiedAt = Math.trunc(modifiedAtMs(info));

    const beside = {
      path: sidecar,
      format: "srt",
      forced: false,
      hearingImpaired: false,
      default: false,
    } as const;

    const file: ResolvedMediaFile = {
      fileId: FILE,
      path: film,
      sizeBytes,
      modifiedAtMs: modifiedAt,
      probe,
      subtitles: [beside],
    };

    const recorded = yield* Ref.make<ReadonlyArray<Recorded>>([]);

    const core = yield* makeFakeCore([
      reply(serverFunctions.recordSubtitleTiming, ({ result }) =>
        Ref.update(recorded, (seen) => [...seen, result]).pipe(
          Effect.as({ outcome: "held" as const, value: "saved" as const }),
        ),
      ),
    ]);

    const resolver = FileResolver.Service.of({ resolve: () => Effect.succeed(file) });
    const trackId = SubtitleTracks.sidecarTrackId(sidecar);

    const { run } = yield* SubtitleTimingJob.handler.pipe(
      Effect.provideContext(yield* Layer.build(core.layer)),
      Effect.provideService(FileResolver.Service, resolver),
    );

    const message = yield* run(
      {
        lease: LEASE,
        payload: {
          kind: "movies.subtitles",
          fileId: FILE,
          trackId,
          revision: options.revision ?? `${String(sizeBytes)}:${String(modifiedAt)}`,
        },
      },
      () => Effect.void,
    );

    /** The track as players get it with `timing` applied. */
    const shown = Effect.fnUntraced(function* (
      timing: Omit<typeof SubtitleTiming.Type, "trackId">,
    ) {
      const converter = yield* SubtitleTracks.Service;

      return yield* converter.toWebVtt(
        {
          ...file,
          subtitles: [{ ...beside, readPath: sidecar }],
          timings: [{ trackId, source: timing.source, map: timing.map }],
        },
        trackId,
      );
    });

    const [result] = yield* Ref.get(recorded);

    return {
      message,
      result,
      shown: result === undefined ? "" : yield* shown(result),
      shownOnceEdited: result === undefined ? "" : yield* shown({ ...result, source: "1:1" }),
      original: yield* fs.readFileString(sidecar),
    };
  }).pipe(Effect.provideContext(services));
}, Effect.scoped);

/** When each cue of `vtt` starts, in milliseconds. */
const startsOf = (vtt: string): ReadonlyArray<number> =>
  [...vtt.matchAll(/^(?:(\d+):)?(\d\d):(\d\d)\.(\d{3}) -->/gmu)].map(
    ([, hours = "0", minutes, seconds, millis]) =>
      ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 + Number(millis),
  );

const assertSpokenOnTime = (vtt: string) => {
  const starts = startsOf(vtt);

  for (const { startMs } of SPOKEN) {
    assert.isTrue(
      starts.some((start) => Math.abs(start - startMs) <= 200),
      `no cue at ${String(startMs)}`,
    );
  }
};

describe.skipIf(!hasFfmpeg)("SubtitleTimingJob", { timeout: 60_000 }, () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("times a late, slower sidecar to the audio, and leaves the file as it was", () =>
      Effect.gen(function* () {
        const subtitle = srtOf(
          SPOKEN,
          (ms) => (ms * 25) / 24 + 7300,
          "00:02:00,000 --> 00:02:01,000",
        );

        const { message, result, shown, shownOnceEdited, original } = yield* timed({ subtitle });

        assert.strictEqual(message, "The subtitle is in sync");
        assert.strictEqual(result?.outcome, "moved");
        assert.strictEqual(result?.evidence, "audio");
        assert.closeTo(result?.map[0]?.rate ?? 0, 24 / 25, 0.001);
        assertSpokenOnTime(shown);

        // The sound description moves with the lines around it.
        assert.match(shown, /00:01:48\.\d{3} --> 00:01:49\.\d{3}\n\[door creaks\]/u);
        assert.strictEqual(original, subtitle);
        assert.include(shownOnceEdited, "02:00.000 --> 02:01.000\n[door creaks]");
      }),
    );

    it.effect("prefers a text track inside the film, which needs no sound", () =>
      Effect.gen(function* () {
        const { result, shown } = yield* timed({
          subtitle: srtOf(SPOKEN, (ms) => ms + 12_000),
          inside: srtOf(SPOKEN, (ms) => ms),
        });

        assert.strictEqual(result?.outcome, "moved");
        assert.strictEqual(result?.evidence, "track");
        assertSpokenOnTime(shown);
      }),
    );

    it.effect("keeps a subtitle that fits, and one it can prove nothing for", () =>
      Effect.gen(function* () {
        const fits = yield* timed({ subtitle: srtOf(SPOKEN, (ms) => ms) });

        assert.deepInclude(fits.result, { outcome: "fits", evidence: "audio", map: [] });

        const other = yield* timed({ subtitle: srtOf(conversation(99, 150), (ms) => ms) });

        assert.deepInclude(other.result, { outcome: "unproven", evidence: null, map: [] });
      }),
    );

    it.effect("records nothing for a film that changed since the check was asked for", () =>
      Effect.gen(function* () {
        const { message, result } = yield* timed({
          subtitle: srtOf(SPOKEN, (ms) => ms),
          revision: "1:1",
        });

        assert.strictEqual(message, "The file changed or left the library");
        assert.isUndefined(result);
      }),
    );

    it.effect("preserves container start offset on MPEG-TS when audio starts after video", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: "subtitle-timing-ts-" });
        const wav = path.join(folder, "voice.wav");
        const film = path.join(folder, "film.ts");
        const sidecar = path.join(folder, "film.en.srt");
        const delaySeconds = 0.9;

        yield* Effect.promise(() => writeSpokenWav(wav, SPOKEN, SECONDS));
        yield* fs.writeFileString(
          sidecar,
          srtOf(SPOKEN, (ms) => ms + Math.round(delaySeconds * 1000)),
        );

        const config = testConfigLayer({
          LIBRARY_ROOTS: folder,
          DATA_DIR: path.join(folder, "data"),
        });

        const services = yield* Layer.build(
          SubtitleTracks.layer.pipe(
            Layer.provideMerge(DiskCache.layer),
            Layer.provideMerge(MediaTools.layer),
            Layer.provideMerge(config),
            Layer.provideMerge(NodeServices.layer),
          ),
        );

        const [result] = yield* Effect.gen(function* () {
          const tools = yield* MediaTools.Service;

          yield* tools.ffmpeg(
            [
              "-nostdin",
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              `color=c=black:s=64x64:r=10:d=${String(SECONDS + 2)}`,
              "-itsoffset",
              String(delaySeconds),
              "-i",
              wav,
              "-map",
              "0:v",
              "-map",
              "1:a",
              "-c:v",
              "mpeg2video",
              "-c:a",
              "mp2",
              "-f",
              "mpegts",
              film,
            ],
            { timeout: Duration.minutes(1) },
          );

          const rawProbe = yield* tools.ffprobe([
            "-v",
            "error",
            "-show_entries",
            "format=start_time:stream=index,codec_type",
            "-of",
            "json",
            film,
          ]);

          const parsed = yield* Schema.decodeEffect(
            Schema.fromJsonString(
              Schema.Struct({
                format: Schema.optionalKey(
                  Schema.Struct({ start_time: Schema.optionalKey(Schema.String) }),
                ),
                streams: Schema.optionalKey(
                  Schema.Array(Schema.Struct({ index: Schema.Finite, codec_type: Schema.String })),
                ),
              }),
            ),
          )(rawProbe);

          const startSeconds = Number(parsed.format?.start_time ?? "0");

          const audioIndex =
            parsed.streams?.find((stream) => stream.codec_type === "audio")?.index ?? 1;

          const info = yield* fs.stat(film);
          const sizeBytes = Number(info.size);
          const modifiedAt = Math.trunc(modifiedAtMs(info));

          const beside = {
            path: sidecar,
            format: "srt",
            forced: false,
            hearingImpaired: false,
            default: false,
          } as const;

          const file: ResolvedMediaFile = {
            fileId: FILE,
            path: film,
            sizeBytes,
            modifiedAtMs: modifiedAt,
            probe: {
              container: "ts",
              formatName: "mpegts",
              durationSeconds: SECONDS + 2,
              startSeconds,
              audio: [{ index: audioIndex, codec: "mp2", channels: 2, default: true }],
              subtitles: [],
              chapters: [],
            },
            subtitles: [beside],
          };

          const recorded = yield* Ref.make<ReadonlyArray<Recorded>>([]);

          const core = yield* makeFakeCore([
            reply(serverFunctions.recordSubtitleTiming, ({ result: saved }) =>
              Ref.update(recorded, (seen) => [...seen, saved]).pipe(
                Effect.as({ outcome: "held" as const, value: "saved" as const }),
              ),
            ),
          ]);

          const resolver = FileResolver.Service.of({ resolve: () => Effect.succeed(file) });
          const trackId = SubtitleTracks.sidecarTrackId(sidecar);

          const { run } = yield* SubtitleTimingJob.handler.pipe(
            Effect.provideContext(yield* Layer.build(core.layer)),
            Effect.provideService(FileResolver.Service, resolver),
          );

          yield* run(
            {
              lease: LEASE,
              payload: {
                kind: "movies.subtitles",
                fileId: FILE,
                trackId,
                revision: `${String(sizeBytes)}:${String(modifiedAt)}`,
              },
            },
            () => Effect.void,
          );

          return yield* Ref.get(recorded);
        }).pipe(Effect.provideContext(services));

        assert.deepInclude(result, { outcome: "fits", evidence: "audio", map: [] });
      }).pipe(Effect.scoped),
    );
  });
});
