import { extname, join } from "node:path";

import { TrackId } from "@lar-media/contracts/ids";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AUDIO_EXTENSIONS, contentTypeFor, isBrowserPlayable } from "./audio-format.ts";
import type { FragmentedProfile, TranscodeProfile } from "./ffmpeg-args.ts";
import { readTrackTags } from "./tag-reader.ts";
import {
  AUDIO_FORMATS,
  type AudioFormat,
  FORMATS_ALBUM,
  writeAudioFormat,
} from "./testing/audio-formats.ts";
import {
  LAR_TEST_TIMEOUT,
  makeDirectory,
  probe,
  removeDirectory,
  runScoped,
  temporaryDirectory,
  transcoderWith,
} from "./testing/music-fixtures.ts";
import * as Transcoder from "./transcoder.ts";

const SECONDS = 30;

const PROFILES_THE_GAPLESS_PLAYER_MAY_ASK_FOR: ReadonlyArray<FragmentedProfile> = [
  "fmp4-flac",
  "fmp4-aac",
];

const OUTPUT_CODEC: Readonly<Record<TranscodeProfile, string>> = {
  "fmp4-flac": "flac",
  "fmp4-aac": "aac",
  "aac-320": "aac",
  "aac-128": "aac",
};

const profilesBrowsersAskFor = (format: AudioFormat): ReadonlyArray<TranscodeProfile> => [
  format.lossless ? "fmp4-flac" : "fmp4-aac",
  ...(format.browser ? [] : ["aac-320" as const]),
];

let library = "";

beforeAll(async () => {
  library = await makeDirectory("formats");
  await Promise.all(FORMATS_ALBUM.map((song) => writeAudioFormat(library, song, SECONDS)));
}, LAR_TEST_TIMEOUT);

afterAll(async () => {
  await removeDirectory(library);
});

describe("audio formats", { timeout: LAR_TEST_TIMEOUT }, () => {
  it("has a format for every extension the scanner accepts, and for no other", () => {
    expect(new Set(AUDIO_FORMATS.map(({ file }) => extname(file).slice(1)))).toEqual(
      AUDIO_EXTENSIONS,
    );
  });

  it.each(FORMATS_ALBUM)("reads the tags, length, and codec of $name", async (song) => {
    const { format } = song;
    const path = join(library, song.name);
    const tags = await Effect.runPromise(readTrackTags(path));

    expect({
      codec: tags.codec,
      lossless: tags.lossless,
      seconds: Math.round(tags.durationMs / 1000),
      title: tags.title,
      artist: tags.artist,
      album: tags.album,
      track: tags.trackNumber,
      browser: isBrowserPlayable(tags.codec, path),
    }).toEqual({
      codec: format.codec,
      lossless: format.lossless,
      seconds: SECONDS,
      title: format.readsTags ? song.title : undefined,
      artist: format.readsTags ? song.artist : undefined,
      album: format.readsTags ? song.album : undefined,
      track: format.readsTags ? song.track : undefined,
      browser: format.browser,
    });
    expect(tags.sampleRate).toBeGreaterThan(0);
    expect(contentTypeFor(path)).not.toBe("application/octet-stream");
  });

  it.each(FORMATS_ALBUM)("transcodes $name to what a browser plays", (song) =>
    runScoped(
      Effect.gen(function* () {
        const { format } = song;
        const transcoder = yield* transcoderWith(yield* temporaryDirectory("data"));

        const profiles = profilesBrowsersAskFor(format);

        const outputs = yield* Effect.forEach(profiles, (profile) =>
          transcoder
            .transcode({
              trackId: TrackId.make(`track${String(song.track)}`),
              profile,
              source: join(library, song.name),
              mtimeMs: 1,
              codec: format.codec,
            })
            .pipe(Effect.flatMap(({ path }) => probe(path))),
        );

        expect(
          outputs.map(({ streams, format: container }) => ({
            codecs: streams.map(({ codec_name }) => codec_name),
            seconds: Math.round(Number(container.duration)),
          })),
        ).toEqual(
          profiles.map((profile) => ({ codecs: [OUTPUT_CODEC[profile]], seconds: SECONDS })),
        );
      }),
    ),
  );

  it.each(FORMATS_ALBUM)("promises the finished timing while it transcodes $name", (song) =>
    runScoped(
      Effect.gen(function* () {
        const transcoder = yield* transcoderWith(yield* temporaryDirectory("data"));

        const timings = yield* Effect.forEach(PROFILES_THE_GAPLESS_PLAYER_MAY_ASK_FOR, (profile) =>
          Effect.scoped(
            Effect.gen(function* () {
              const opened = yield* transcoder.open({
                trackId: TrackId.make(`track${String(song.track)}`),
                profile,
                source: join(library, song.name),
                mtimeMs: 1,
                codec: song.format.codec,
              });

              if (!Transcoder.Opened.$is("Live")(opened)) throw new Error("Expected a live stream");
              const live = Option.getOrThrow(opened.timing);
              const finished = Option.getOrThrow((yield* opened.finished).timing);

              return {
                live: { profile, priming: live.primingSamples, rate: live.sampleRate },
                finished: { profile, priming: finished.primingSamples, rate: finished.sampleRate },
              };
            }),
          ),
        );

        expect(timings.map(({ live }) => live)).toEqual(timings.map(({ finished }) => finished));
      }),
    ),
  );
});
