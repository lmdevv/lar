import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { classifyChapters } from "@lar-media/contracts/segment-chapters";
import { Effect, FileSystem, Layer, Path } from "effect";

import { toCatalogProbe } from "../core/catalog-records.ts";
import { kindOf } from "../playback/source-colours.ts";
import { fromPicture, withRpus } from "../testing/dolby-vision-rpu.ts";
import { ffprobeRunsOf, writeNotingFfprobe } from "../testing/fake-ffmpeg.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { dolbyVisionBox, withSampleEntryBox } from "../testing/mp4-boxes.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { parseFfprobeJson, probeFile } from "./media-probe.ts";
import * as MediaTools from "./media-tools.ts";

const hasFfmpeg = await ffmpegAvailable();

interface StreamJson {
  readonly index: number;
  readonly codec_type: string;
  readonly codec_name: string;
  readonly profile?: string;
  readonly level?: number;
  readonly pix_fmt?: string;
  readonly width?: number;
  readonly height?: number;
  readonly avg_frame_rate?: string;
  readonly r_frame_rate?: string;
  readonly color_transfer?: string;
  readonly field_order?: string;
  readonly side_data_list?: ReadonlyArray<{ readonly side_data_type: string }>;
  readonly channels?: number;
  readonly channel_layout?: string;
  readonly sample_rate?: string;
  readonly disposition?: {
    readonly default?: number;
    readonly forced?: number;
    readonly hearing_impaired?: number;
    readonly attached_pic?: number;
  };
  readonly tags?: {
    readonly language?: string;
    readonly title?: string;
    readonly DURATION?: string;
  };
  readonly start_time?: string;
  readonly duration?: string;
}

const ffprobe = (streams: ReadonlyArray<StreamJson>, formatName = "matroska,webm") =>
  JSON.stringify({
    format: {
      format_name: formatName,
      duration: "5400.25",
      start_time: "0.000000",
      bit_rate: "8000000",
    },
    streams,
  });

/** The frame rate read for a 640x360 H.264 stream whose rates ffprobe reports as `rates`. */
const frameRateOf = (rates: Pick<StreamJson, "avg_frame_rate" | "r_frame_rate">) =>
  parseFfprobeJson(
    ffprobe(
      [{ index: 0, codec_type: "video", codec_name: "h264", width: 640, height: 360, ...rates }],
      "mov,mp4,m4a,3gp,3g2,mj2",
    ),
    "/library/Clip (2024)/Clip (2024).mp4",
  ).pipe(Effect.map((probe) => probe.video?.frameRate));

/** The field order read for a 720x576 MPEG-2 stream whose field order ffprobe reports as `order`. */
const SD_MPEG2: StreamJson = {
  index: 0,
  codec_type: "video",
  codec_name: "mpeg2video",
  width: 720,
  height: 576,
};

const fieldOrderOf = (order: string | undefined) =>
  parseFfprobeJson(
    ffprobe([order === undefined ? SD_MPEG2 : { ...SD_MPEG2, field_order: order }]),
    "/library/Clip (2004)/Clip (2004).mkv",
  ).pipe(Effect.map((probe) => probe.video?.fieldOrder));

describe("parseFfprobeJson", () => {
  it.effect(
    "reads the field order a stream says, the field coded first as the one shown first",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* fieldOrderOf("progressive"), "progressive");
        assert.strictEqual(yield* fieldOrderOf("tt"), "tff");
        // ffmpeg's encoders mark top-field-first pictures `tb`, and Matroska keeps it.
        assert.strictEqual(yield* fieldOrderOf("tb"), "tff");
        assert.strictEqual(yield* fieldOrderOf("bb"), "bff");
        assert.strictEqual(yield* fieldOrderOf("bt"), "bff");
        assert.strictEqual(yield* fieldOrderOf("unknown"), "unknown");
        assert.strictEqual(yield* fieldOrderOf(undefined), "unknown");
      }),
  );

  it.effect("reads the most frames a second the stream reports", () =>
    Effect.gen(function* () {
      // 4 s at 60 fps then 12 s at 15 fps, as ffprobe reads it.
      assert.strictEqual(yield* frameRateOf({ avg_frame_rate: "105/4", r_frame_rate: "60/1" }), 60);
      assert.approximately(
        (yield* frameRateOf({ avg_frame_rate: "30000/1001", r_frame_rate: "30000/1001" })) ?? 0,
        29.97,
        0.001,
      );
      // A millisecond timestamp clock read as a base rate leaves the average.
      assert.approximately(
        (yield* frameRateOf({ avg_frame_rate: "30000/1001", r_frame_rate: "1000/1" })) ?? 0,
        29.97,
        0.001,
      );
      // Jittered timestamps on a fast stream: the base rate is their clock, far above any picture rate.
      assert.approximately(
        (yield* frameRateOf({ avg_frame_rate: "80000/687", r_frame_rate: "2000/1" })) ?? 0,
        116.45,
        0.01,
      );
      // A slow-motion recording keeps its picture rate.
      assert.strictEqual(
        yield* frameRateOf({ avg_frame_rate: "120/1", r_frame_rate: "240/1" }),
        240,
      );
      assert.strictEqual(yield* frameRateOf({ r_frame_rate: "25/1" }), 25);
      assert.strictEqual(yield* frameRateOf({}), undefined);
    }),
  );

  it.effect("reads Dolby Vision, bitmap subtitles, and skips cover art", () =>
    Effect.gen(function* () {
      const probe = yield* parseFfprobeJson(
        ffprobe([
          {
            index: 0,
            codec_type: "video",
            codec_name: "mjpeg",
            width: 600,
            height: 900,
            disposition: { attached_pic: 1 },
          },
          {
            index: 1,
            codec_type: "video",
            codec_name: "hevc",
            profile: "Main 10",
            level: 153,
            pix_fmt: "yuv420p10le",
            width: 3840,
            height: 2160,
            avg_frame_rate: "24000/1001",
            color_transfer: "smpte2084",
            side_data_list: [{ side_data_type: "DOVI configuration record" }],
          },
          {
            index: 2,
            codec_type: "audio",
            codec_name: "truehd",
            channels: 8,
            channel_layout: "7.1",
            sample_rate: "48000",
            disposition: { default: 1 },
            tags: { language: "eng", title: "Atmos", DURATION: "01:29:59.750000000" },
            start_time: "0.500000",
          },
          {
            index: 3,
            codec_type: "subtitle",
            codec_name: "hdmv_pgs_subtitle",
            disposition: { forced: 1 },
            tags: { language: "eng" },
          },
          {
            index: 4,
            codec_type: "subtitle",
            codec_name: "ass",
            disposition: { hearing_impaired: 1 },
            tags: { language: "jpn" },
          },
        ]),
        "/library/Movie (2020)/Movie (2020).mkv",
      );

      assert.strictEqual(probe.container, "mkv");
      assert.strictEqual(probe.durationSeconds, 5400.25);
      assert.strictEqual(probe.bitRate, 8_000_000);
      assert.deepStrictEqual(
        [probe.video?.index, probe.video?.dynamicRange, probe.video?.bitDepth],
        [1, "dolby-vision", 10],
      );
      assert.approximately(probe.video?.frameRate ?? 0, 23.976, 0.001);
      assert.deepStrictEqual(probe.audio[0], {
        index: 2,
        codec: "truehd",
        profile: undefined,
        channels: 8,
        channelLayout: "7.1",
        sampleRate: 48_000,
        language: "eng",
        title: "Atmos",
        default: true,
        endSeconds: 5399.75,
      });
      assert.deepStrictEqual(
        probe.subtitles.map((track) => [
          track.codec,
          track.kind,
          track.forced,
          track.hearingImpaired,
        ]),
        [
          ["hdmv_pgs_subtitle", "bitmap", true, false],
          ["ass", "text", false, true],
        ],
      );
    }),
  );

  it.effect("reads where an audio track ends from its duration, or not at all", () =>
    Effect.gen(function* () {
      const probe = yield* parseFfprobeJson(
        ffprobe(
          [
            {
              index: 1,
              codec_type: "audio",
              codec_name: "ac3",
              start_time: "1.400000",
              duration: "6.016000",
            },
            { index: 2, codec_type: "audio", codec_name: "ac3", start_time: "1.400000" },
          ],
          "mpegts",
        ),
        "/media/recording.ts",
      );

      assert.approximately(probe.audio[0]?.endSeconds ?? 0, 7.416, 0.000_001);
      assert.isUndefined(probe.audio[1]?.endSeconds);
    }),
  );

  it.effect("tells MP4 from MOV and WebM from Matroska by extension, and HLG from PQ", () =>
    Effect.gen(function* () {
      const hlg = [
        {
          index: 0,
          codec_type: "video",
          codec_name: "hevc",
          width: 1920,
          height: 1080,
          color_transfer: "arib-std-b67",
        },
      ];

      const mov = yield* parseFfprobeJson(ffprobe(hlg, "mov,mp4,m4a,3gp,3g2,mj2"), "/a/clip.MOV");
      const webm = yield* parseFfprobeJson(ffprobe(hlg), "/a/clip.webm");

      assert.deepStrictEqual(
        [mov.container, webm.container, mov.video?.dynamicRange],
        ["mov", "webm", "hlg"],
      );
    }),
  );

  it.effect("reads chapters from the first frame, in order, without empty markers", () =>
    Effect.gen(function* () {
      const json = JSON.stringify({
        format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "300.0", start_time: "1.5" },
        streams: [],
        chapters: [
          { start_time: "61.5", end_time: "131.5", tags: { title: "The Wall" } },
          { start_time: "1.5", end_time: "61.5", tags: { title: "Opening" } },
          { start_time: "131.5", end_time: "301.5", tags: { title: " " } },
          { start_time: "301.5", end_time: "301.5", tags: { title: "Empty" } },
          { start_time: "nope", end_time: "1" },
        ],
      });

      const probe = yield* parseFfprobeJson(json, "/media/feature.mp4");

      assert.isTrue(probe.unsafeChapters);
      assert.deepStrictEqual(probe.chapters, [
        { startSeconds: 0, endSeconds: 60, title: "Opening" },
        { startSeconds: 60, endSeconds: 130, title: "The Wall" },
        { startSeconds: 130, endSeconds: 300, title: undefined },
      ]);
    }),
  );

  it.effect("keeps localized and case-variant names, preferring the default title", () =>
    Effect.gen(function* () {
      const json = JSON.stringify({
        format: { format_name: "mp4", duration: "300" },
        streams: [],
        chapters: [
          { start_time: "0", end_time: "10", tags: { "TITLE-fra": " Précédemment " } },
          { start_time: "10", end_time: "30", tags: { "title-eng": "Intro", title: "Vorspann" } },
          { start_time: "30", end_time: "300", tags: { TITLE: "Main" } },
          { start_time: "300", end_time: "300" },
        ],
      });

      const probe = yield* parseFfprobeJson(json, "/media/feature.mp4");

      assert.isUndefined(probe.unsafeChapters);
      assert.deepStrictEqual(
        probe.chapters.map((chapter) => chapter.title),
        ["Précédemment", "Vorspann", "Main"],
      );
    }),
  );

  it.effect("requires the Matroska edition to be checked before using its chapters for skips", () =>
    Effect.gen(function* () {
      const json = JSON.stringify({
        format: { format_name: "matroska,webm", duration: "300" },
        streams: [],
        chapters: [{ start_time: "0", end_time: "60", tags: { title: "Intro" } }],
      });

      const probe = yield* parseFfprobeJson(json, "/media/feature.mkv");

      assert.isTrue(probe.unsafeChapters);
      assert.strictEqual(probe.chapters[0]?.title, "Intro");
    }),
  );

  it.effect("fails with a typed error on output that is not a probe", () =>
    Effect.gen(function* () {
      const error = yield* parseFfprobeJson("{}", "/a/b.mkv").pipe(Effect.flip);

      assert.strictEqual(
        error.message,
        "Media probe invalid: ffprobe output did not describe a media file",
      );
    }),
  );
});

const QUIET = ["-hide_banner", "-nostdin", "-v", "error", "-y"];

/**
 * Writes `seconds` of raw HEVC Main 10 at 24 fps in `transfer` over BT.2020 (stating no colour
 * without it, as profile 5's IPT-PQ-c2) into `raw`, each picture followed by an RPU: one group of
 * pictures, or a key frame every `keyint` pictures repeating the parameter sets; from picture
 * `cutAt` on when given, as a cut that starts mid-group leaves it.
 */
const rawWithRpus = Effect.fn(function* (
  raw: string,
  options: {
    readonly seconds: number;
    readonly transfer?: string | undefined;
    readonly keyint?: number;
    readonly cutAt?: number;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const media = yield* MediaTools.Service;
  const keyint = options.keyint ?? 1000;

  yield* media.ffmpeg([
    ...QUIET,
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=320x240:rate=24:duration=${String(options.seconds)}`,
    "-vf",
    options.transfer === undefined
      ? "format=yuv420p10le"
      : `setparams=color_primaries=bt2020:color_trc=${options.transfer}:colorspace=bt2020nc,format=yuv420p10le`,
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-x265-params",
    `log-level=error:bframes=0:keyint=${String(keyint)}:min-keyint=${String(keyint)}:scenecut=0:repeat-headers=1`,
    "-f",
    "hevc",
    raw,
  ]);

  const rpus = withRpus(yield* fs.readFile(raw));

  yield* fs.writeFile(raw, options.cutAt === undefined ? rpus : fromPicture(rpus, options.cutAt));
});

/**
 * Writes `rawWithRpus`'s stream into the MP4 `file` with Dolby Vision 8.`compatibility`'s record
 * (none without it, as a plain `-c copy` leaves one); from `trim` seconds in when given, as a
 * phone's trim keeps the pictures before it and an edit list that skips them.
 */
const dolbyVision8 = Effect.fn(function* (
  file: string,
  options: Parameters<typeof rawWithRpus>[1] & {
    readonly compatibility?: number;
    readonly trim?: number;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const media = yield* MediaTools.Service;
  const raw = `${file}.hevc`;
  const plain = `${file}.plain.mp4`;
  const trimmed = `${file}.trimmed.mp4`;

  yield* rawWithRpus(raw, options);
  yield* media.ffmpeg([
    ...QUIET,
    "-framerate",
    "24",
    "-f",
    "hevc",
    "-i",
    raw,
    "-c",
    "copy",
    "-tag:v",
    "hvc1",
    plain,
  ]);

  const cut =
    options.trim === undefined
      ? plain
      : yield* media
          .ffmpeg([...QUIET, "-ss", String(options.trim), "-i", plain, "-c", "copy", trimmed])
          .pipe(Effect.as(trimmed));

  const bytes = yield* fs.readFile(cut);

  yield* fs.writeFile(
    file,
    options.compatibility === undefined
      ? bytes
      : withSampleEntryBox(bytes, dolbyVisionBox(8, 6, options.compatibility)),
  );
});

/** Writes `rawWithRpus`'s stream into the MPEG-TS `file`, which keeps no configuration record. */
const recordless = Effect.fn(function* (file: string, options: Parameters<typeof rawWithRpus>[1]) {
  const media = yield* MediaTools.Service;
  const raw = `${file}.hevc`;

  yield* rawWithRpus(raw, options);
  yield* media.ffmpeg([...QUIET, "-framerate", "24", "-f", "hevc", "-i", raw, "-c", "copy", file]);
});

describe.runIf(hasFfmpeg)("probeFile", () => {
  layer(
    MediaTools.layer.pipe(
      Layer.provide(testConfigLayer({})),
      Layer.provideMerge(NodeServices.layer),
    ),
  )((tools) => {
    tools.effect("retains an ordered edition for navigation without making it skippable", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const media = yield* MediaTools.Service;
        const root = yield* fs.makeTempDirectoryScoped();
        const file = path.join(root, "episode.mkv");
        const metadata = path.join(root, "chapters.txt");

        yield* fs.writeFileString(
          metadata,
          [
            ";FFMETADATA1",
            "[CHAPTER]",
            "TIMEBASE=1/1000",
            "START=0",
            "END=15000",
            "title=オープニング",
            "[CHAPTER]",
            "TIMEBASE=1/1000",
            "START=15000",
            "END=120000",
            "title=本編",
            "",
          ].join("\n"),
        );
        yield* media.ffmpeg([
          ...QUIET,
          "-f",
          "lavfi",
          "-i",
          "color=black:s=16x16:r=1:d=120",
          "-i",
          metadata,
          "-map",
          "0:v",
          "-map_chapters",
          "1",
          "-c:v",
          "libx264",
          "-write_crc32",
          "0",
          file,
        ]);

        const local = toCatalogProbe(yield* probeFile(file));

        assert.isUndefined(local.unsafeChapters);
        assert.deepStrictEqual(classifyChapters(local.chapters, local.durationMs), [
          { startMs: 0, endMs: 15_000, source: "chapter", kind: "intro", confidence: 0.95 },
        ]);

        // Replace EditionFlagDefault=1 with EditionFlagOrdered=1, preserving all element sizes.
        const bytes = Buffer.from(yield* fs.readFile(file));
        const flag = bytes.indexOf(Buffer.from("45db8101", "hex"));

        assert.isAtLeast(flag, 0);
        bytes[flag + 1] = 0xdd;
        yield* fs.writeFile(file, bytes);
        const ordered = toCatalogProbe(yield* probeFile(file));

        assert.deepStrictEqual(ordered.chapters, local.chapters);
        assert.isTrue(ordered.unsafeChapters);
      }).pipe(Effect.scoped),
    );

    tools.effect(
      "reads the colour the pictures state over a container's tag that contradicts it",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const media = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped();
          const dv81 = path.join(root, "Tagged (2026).mp4");

          yield* dolbyVision8(dv81, { seconds: 1, transfer: "smpte2084", compatibility: 1 });

          // Matroska's colour, as a muxer that writes its own sets it, says BT.709 where every
          // picture's VUI says PQ.
          for (const [name, input, extra] of [
            ["HDR10 (2026).mkv", dv81, ["-bsf:v", "dovi_rpu=strip=1"]],
            ["Dolby Vision (2026).mkv", dv81, ["-strict", "unofficial"]],
          ] as const) {
            const file = path.join(root, name);

            yield* media.ffmpeg([
              ...QUIET,
              "-i",
              input,
              "-c",
              "copy",
              ...extra,
              "-color_trc",
              "bt709",
              "-color_primaries",
              "bt709",
              file,
            ]);

            const { video } = yield* probeFile(file);

            assert.deepInclude(video?.colour, { transfer: "smpte2084", primaries: "bt2020" }, name);
          }

          const plain = yield* probeFile(path.join(root, "HDR10 (2026).mkv"));
          const recorded = yield* probeFile(path.join(root, "Dolby Vision (2026).mkv"));

          assert.strictEqual(plain.video?.dynamicRange, "hdr10");
          assert.strictEqual(
            recorded.video === undefined ? "" : kindOf(recorded.video),
            "dolby-vision-8.1",
          );
        }).pipe(Effect.scoped),
      60_000,
    );

    tools.effect(
      "reads a trim's first picture past its edit list",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const trimmed = path.join(root, "Trimmed (2026).mp4");

          // An iPhone's 8.4 trimmed half a second in: its first 12 pictures decode but are not
          // shown, so the first run reads none and the second reads the trim's key frame.
          yield* dolbyVision8(trimmed, {
            seconds: 2,
            transfer: "arib-std-b67",
            compatibility: 4,
            trim: 0.5,
          });

          const shown = (yield* probeFile(trimmed)).video;

          assert.strictEqual(shown?.dolbyVisionRpu, true);
          assert.strictEqual(shown === undefined ? "" : kindOf(shown), "dolby-vision-8.4");
        }).pipe(Effect.scoped),
      60_000,
    );

    tools.effect(
      "reads RPUs with no record in MPEG-TS as the range their pictures state, whole or cut mid-group",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const read: Record<string, ReadonlyArray<unknown>> = {};

          // MPEG-TS keeps no configuration record, as `ffmpeg -i dv81.mp4 -c copy out.ts` shows; a
          // cut's first packets decode to no picture, so the RPU is read on the first that does.
          for (const [name, options] of [
            ["PQ", { seconds: 1, transfer: "smpte2084" }],
            ["HLG", { seconds: 1, transfer: "arib-std-b67" }],
            ["PQ cut", { seconds: 2, transfer: "smpte2084", keyint: 24, cutAt: 5 }],
            ["HLG cut", { seconds: 2, transfer: "arib-std-b67", keyint: 24, cutAt: 5 }],
          ] as const) {
            const file = path.join(root, `${name} (2026).ts`);

            yield* recordless(file, options);
            const { video } = yield* probeFile(file);

            read[name] = [
              video?.dynamicRange,
              video?.dolbyVision,
              video?.dolbyVisionRpu,
              video === undefined ? "" : kindOf(video),
            ];
          }

          assert.deepStrictEqual(read, {
            PQ: ["hdr10", undefined, true, "hdr10"],
            HLG: ["hlg", undefined, true, "hlg"],
            "PQ cut": ["hdr10", undefined, true, "hdr10"],
            "HLG cut": ["hlg", undefined, true, "hlg"],
          });
        }).pipe(Effect.scoped),
      60_000,
    );

    tools.effect(
      "reads RPUs with no configuration record as the range their pictures state, keeping their RPU flag",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped();
          const read: Record<string, ReadonlyArray<unknown>> = {};

          // A plain `-c copy` to MP4 writes no `dvcC`/`dvvC`: what `dolbyVision8` writes unrecorded.
          for (const [name, transfer] of [
            ["PQ", "smpte2084"],
            ["HLG", "arib-std-b67"],
            ["IPT", undefined],
          ] as const) {
            const file = path.join(root, `${name} (2026).mp4`);

            yield* dolbyVision8(file, { seconds: 1, transfer });
            const { video } = yield* probeFile(file);

            read[name] = [
              video?.dynamicRange,
              video?.dolbyVision,
              video?.dolbyVisionRpu,
              video === undefined ? "" : kindOf(video),
            ];
          }

          assert.deepStrictEqual(read, {
            PQ: ["hdr10", undefined, true, "hdr10"],
            HLG: ["hlg", undefined, true, "hlg"],
            IPT: ["sdr", undefined, true, "dolby-vision-no-record"],
          });
        }).pipe(Effect.scoped),
      60_000,
    );

    tools.effect("reads the picture's first frame in a file whose first packets are audio", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const media = yield* MediaTools.Service;
        const file = path.join(yield* fs.makeTempDirectoryScoped(), "Audio First (2026).mkv");

        // The picture starts half a second in, so Matroska writes audio's packets first, and keeps
        // HEVC's mastering display and content light level only in the pictures' SEI messages.
        yield* media.ffmpeg([
          "-hide_banner",
          "-nostdin",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2",
          "-itsoffset",
          "0.5",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=320x180:rate=24:duration=1",
          "-map",
          "1:v",
          "-map",
          "0:a",
          "-c:v",
          "libx265",
          "-vf",
          "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,format=yuv420p10le",
          "-x265-params",
          "log-level=error:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400",
          "-c:a",
          "aac",
          file,
        ]);

        const { video } = yield* probeFile(file);

        assert.strictEqual(video?.dynamicRange, "hdr10");
        assert.deepStrictEqual(video?.colour?.mastering, {
          minLuminance: 0.005,
          maxLuminance: 1000,
          primaries: {
            red: { x: 0.68, y: 0.32 },
            green: { x: 0.265, y: 0.69 },
            blue: { x: 0.15, y: 0.06 },
            whitePoint: { x: 0.3127, y: 0.329 },
          },
        });
        assert.deepStrictEqual(video?.colour?.contentLight, { maxCll: 1000, maxFall: 400 });
      }).pipe(Effect.scoped),
    );
  });
});

const noting = await writeNotingFfprobe(false);

const stalling = await writeNotingFfprobe(true);

/** The arguments of each run the ffprobe at `script` has made, one per line. */
const runsOf = (script: string) =>
  FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.readFileString(ffprobeRunsOf(script))));

const toolsWith = (script: string) =>
  MediaTools.layer.pipe(
    Layer.provide(testConfigLayer({ FFPROBE_PATH: script })),
    Layer.provideMerge(NodeServices.layer),
  );

describe.runIf(hasFfmpeg)("probeFile's picture runs", () => {
  layer(toolsWith(noting), { excludeTestServices: true })((tools) => {
    tools.effect("reads no picture where the streams show none to read", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const media = yield* MediaTools.Service;
        const file = path.join(yield* fs.makeTempDirectoryScoped(), "Soundtrack (2026).mkv");

        yield* media.ffmpeg([
          ...QUIET,
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=20",
          "-c:a",
          "aac",
          file,
        ]);

        const probe = yield* probeFile(file);

        assert.isUndefined(probe.video);
        assert.lengthOf(probe.audio, 1);
        assert.notInclude(yield* runsOf(noting), "%+#64", "no read on for a picture");
      }).pipe(Effect.scoped),
    );
  });

  layer(toolsWith(stalling), { excludeTestServices: true })((tools) => {
    tools.effect(
      "leaves the RPU not known, not absent, when no picture comes within the read's bound",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const file = path.join(yield* fs.makeTempDirectoryScoped(), "Far (2026).mp4");

          yield* dolbyVision8(file, { seconds: 1, transfer: "smpte2084", compatibility: 1 });

          const started = Date.now();
          const { video } = yield* probeFile(file);

          assert.isBelow(Date.now() - started, 9000, "the read's 5 seconds bound it");
          assert.include(yield* runsOf(stalling), "%+#64");
          assert.strictEqual(video?.dolbyVisionRpu, undefined);
          assert.strictEqual(video === undefined ? "" : kindOf(video), "dolby-vision-8.1");
        }).pipe(Effect.scoped),
      30_000,
    );
  });
});
