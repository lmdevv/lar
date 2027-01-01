import { join } from "node:path";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer } from "effect";

import { MediaFileId } from "@lar-media/contracts/ids";

import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import {
  formatAssTimestampMs,
  formatWebVttTimestampMs,
  parseAssDialogueIntervals,
} from "./timeline-transform.ts";
import {
  bitmapPacketsToIntervals,
  estimateSubtitleTiming,
  estimateTimingTransform,
  invertSilenceToSpeech,
  MAX_ESTIMATOR_SPAN_MS,
  parseBitmapPackets,
  parseSilenceIntervals,
  pickPrimaryAudioStream,
  planAudioWindows,
  type TimeInterval,
} from "./timing-estimator.ts";

const hasFfmpeg = await ffmpegAvailable();

const VOBSUB_FIXTURE = join(import.meta.dirname, "..", "testing", "fixtures", "vobsub.mkv");

const PAL_TO_NTSC = 25 / (24_000 / 1001);

const buildVtt = (intervals: ReadonlyArray<TimeInterval>): string =>
  [
    "WEBVTT",
    "",
    ...intervals.flatMap((interval, index) => [
      `${formatWebVttTimestampMs(interval.startMs)} --> ${formatWebVttTimestampMs(interval.endMs)}`,
      `Line ${String(index + 1)}`,
      "",
    ]),
  ].join("\n");

const buildAss = (intervals: ReadonlyArray<TimeInterval>): string =>
  [
    "[Script Info]",
    "ScriptType: v4.00+",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1",
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...intervals.map(
      (interval, index) =>
        `Dialogue: 0,${formatAssTimestampMs(interval.startMs)},${formatAssTimestampMs(interval.endMs)},Default,,0,0,0,,Ref ${String(index + 1)}`,
    ),
    "",
  ].join("\n");

/** Ten irregular speech bursts spread across 45 seconds so off-sync offsets have low overlap. */
const SPEECH_BURSTS: ReadonlyArray<TimeInterval> = [
  { startMs: 3_000, endMs: 4_600 },
  { startMs: 7_200, endMs: 8_900 },
  { startMs: 11_500, endMs: 13_100 },
  { startMs: 16_800, endMs: 18_300 },
  { startMs: 21_400, endMs: 23_200 },
  { startMs: 26_100, endMs: 27_600 },
  { startMs: 30_900, endMs: 32_700 },
  { startMs: 35_400, endMs: 37_000 },
  { startMs: 39_600, endMs: 41_300 },
  { startMs: 43_000, endMs: 44_600 },
];

describe("timing estimator (pure interval engine)", () => {
  it("parses silencedetect metadata and inverts silences into speech intervals", () => {
    const metadata = [
      "frame:0 pts:0 pts_time:0",
      "lavfi.silence_start=0",
      "lavfi.silence_end=2.5",
      "lavfi.silence_start=4.0",
      "lavfi.silence_end=7.0",
      "lavfi.silence_start=9.0",
    ].join("\n");

    const silences = parseSilenceIntervals(metadata, 0, 10_000);

    assert.deepStrictEqual(silences, [
      { startMs: 0, endMs: 2_500 },
      { startMs: 4_000, endMs: 7_000 },
      { startMs: 9_000, endMs: 10_000 },
    ]);

    assert.deepStrictEqual(invertSilenceToSpeech(silences, 0, 10_000), [
      { startMs: 2_500, endMs: 4_000 },
      { startMs: 7_000, endMs: 9_000 },
    ]);
  });

  it("recovers a pure constant offset accurately", () => {
    // Candidate cues are 3200 ms early => true transform needs offsetMs = +3200.
    const candidate = SPEECH_BURSTS.flatMap((item) => {
      const startMs = item.startMs - 3_200;
      const endMs = item.endMs - 3_200;

      return startMs >= 0 ? [{ startMs, endMs }] : [];
    });

    const outcome = estimateTimingTransform(candidate, SPEECH_BURSTS, "auto-audio");

    assert.strictEqual(outcome.status, "estimated");

    if (outcome.status === "estimated") {
      assert.strictEqual(outcome.transform.source, "auto-audio");
      assert.isUndefined(outcome.transform.rateScale);
      assert.approximately(outcome.transform.offsetMs, 3_200, 30);
      assert.isAtLeast(outcome.transform.confidence ?? 0, 0.7);
    }
  });

  it("recovers combined PAL/NTSC rate drift and offset", () => {
    // Reference runs at 23.976fps while candidate was timed at 25fps + 1800ms early:
    // reference_t = candidate_t * (25/23.976) + 1800
    const reference: ReadonlyArray<TimeInterval> = Array.from({ length: 16 }, (_, index) => {
      const startMs = 4_000 + index * 5_500 + (index % 3) * 400;

      return { startMs, endMs: startMs + 1_400 };
    });

    const candidate: ReadonlyArray<TimeInterval> = reference.map((item) => ({
      startMs: Math.round((item.startMs - 1_800) / PAL_TO_NTSC),
      endMs: Math.round((item.endMs - 1_800) / PAL_TO_NTSC),
    }));

    const outcome = estimateTimingTransform(candidate, reference, "auto-reference");

    assert.strictEqual(outcome.status, "estimated");

    if (outcome.status === "estimated") {
      assert.strictEqual(outcome.transform.source, "auto-reference");
      assert.approximately(outcome.transform.rateScale ?? 1, PAL_TO_NTSC, 0.0001);
      assert.approximately(outcome.transform.offsetMs, 1_800, 30);
    }
  });

  it("suppresses negligible offsets as already-synced", () => {
    const slightlyOff = SPEECH_BURSTS.map((item) => ({
      startMs: item.startMs + 40,
      endMs: item.endMs + 40,
    }));

    const outcome = estimateTimingTransform(slightlyOff, SPEECH_BURSTS, "auto-reference");

    assert.strictEqual(outcome.status, "already-synced");
  });

  it("rejects constant speech noise and insufficient cues with low-confidence", () => {
    const allSpeech: ReadonlyArray<TimeInterval> = [
      { startMs: 0, endMs: 50_000 },
      { startMs: 50_500, endMs: 60_000 },
    ];

    const noisyOutcome = estimateTimingTransform(SPEECH_BURSTS, allSpeech, "auto-audio");

    assert.strictEqual(noisyOutcome.status, "low-confidence");

    const tooFew = estimateTimingTransform(
      SPEECH_BURSTS.slice(0, 2),
      SPEECH_BURSTS,
      "auto-reference",
    );

    assert.strictEqual(tooFew.status, "low-confidence");
  });

  it("ignores corrupt 1000-hour reference intervals and 999999999999-hour ASS lines without throwing RangeError or spiking RAM", () => {
    const referenceWithHugeOutlier: ReadonlyArray<TimeInterval> = [
      ...SPEECH_BURSTS,
      { startMs: 3_600_000_000, endMs: 3_600_002_000 },
    ];

    const candidate = SPEECH_BURSTS.map((item) => ({
      startMs: item.startMs - 1_500,
      endMs: item.endMs - 1_500,
    }));

    const outcome = estimateTimingTransform(candidate, referenceWithHugeOutlier, "auto-reference");

    assert.strictEqual(outcome.status, "estimated");

    if (outcome.status === "estimated") {
      assert.isUndefined(outcome.transform.rateScale);
      assert.approximately(outcome.transform.offsetMs, 1_500, 30);
    }

    const corruptAss = [
      buildAss(SPEECH_BURSTS),
      "Dialogue: 0,999999999999:00:00.00,999999999999:00:02.00,Default,,0,0,0,,Corrupt",
      "",
    ].join("\n");

    const parsedAss = parseAssDialogueIntervals(corruptAss, 0, {
      maxTimelineMs: MAX_ESTIMATOR_SPAN_MS,
    });

    assert.lengthOf(parsedAss, SPEECH_BURSTS.length);

    const assOutcome = estimateTimingTransform(candidate, parsedAss, "auto-reference");

    assert.strictEqual(assOutcome.status, "estimated");

    if (assOutcome.status === "estimated") {
      assert.approximately(assOutcome.transform.offsetMs, 1_500, 30);
    }

    const bitmapListing = [
      "pts_time=1.000000|duration_time=2.000000|size=1500",
      "pts_time=3600000.000000|duration_time=2.000000|size=1500",
      "pts_time=99999999999999.000000|duration_time=N/A|size=1500",
      "pts_time=5.000000|duration_time=N/A|size=1500",
    ].join("\n");

    const parsed = parseBitmapPackets(bitmapListing, 0, MAX_ESTIMATOR_SPAN_MS);

    assert.deepStrictEqual(parsed, [
      { ptsMs: 1_000, durationMs: 2_000, sizeBytes: 1500 },
      { ptsMs: 5_000, sizeBytes: 1500 },
    ]);
  });

  it("treats each VobSub packet as its own cue while pairing PGS display and clear packets", () => {
    const vobsubIntervals = bitmapPacketsToIntervals(
      [
        { ptsMs: 0, sizeBytes: 1538 },
        { ptsMs: 4_000, sizeBytes: 1572 },
        { ptsMs: 5_500, sizeBytes: 1490 },
        { ptsMs: 9_000, durationMs: 3_200, sizeBytes: 1610 },
      ],
      "dvd_subtitle",
    );

    assert.deepStrictEqual(vobsubIntervals, [
      { startMs: 0, endMs: 2_500 },
      { startMs: 4_000, endMs: 5_400 },
      { startMs: 5_500, endMs: 8_000 },
      { startMs: 9_000, endMs: 12_200 },
    ]);

    const pgsIntervals = bitmapPacketsToIntervals(
      [
        { ptsMs: 0, sizeBytes: 22 },
        { ptsMs: 0, sizeBytes: 878 },
        { ptsMs: 0, sizeBytes: 3 },
        { ptsMs: 2_000, sizeBytes: 14 },
        { ptsMs: 2_000, sizeBytes: 16 },
        { ptsMs: 6_000, sizeBytes: 912 },
        { ptsMs: 8_300, sizeBytes: 28 },
      ],
      "hdmv_pgs_subtitle",
    );

    assert.deepStrictEqual(pgsIntervals, [
      { startMs: 0, endMs: 2_000 },
      { startMs: 6_000, endMs: 8_300 },
    ]);
  });

  it("plans bounded head+tail audio windows for long features and picks non-commentary default audio", () => {
    // <= 20 min uses a single pass.
    assert.deepStrictEqual(planAudioWindows(900, SPEECH_BURSTS), [
      { startSec: 0, durationSec: 900 },
    ]);

    // 2-hour movie with a 4-minute silent opening samples head past intro + tail near end.
    const longCues: ReadonlyArray<TimeInterval> = [
      { startMs: 240_000, endMs: 242_000 },
      { startMs: 6_600_000, endMs: 6_602_000 },
    ];

    const windows = planAudioWindows(7_200, longCues);

    assert.lengthOf(windows, 2);
    assert.strictEqual(windows[0]?.startSec, 180);
    assert.strictEqual(windows[0]?.durationSec, 600);
    assert.strictEqual(windows[1]?.durationSec, 600);
    assert.isAtLeast(windows[1]?.startSec ?? 0, 5_900);

    const picked = pickPrimaryAudioStream({
      fileId: MediaFileId.make("audio-pick"),
      path: "/tmp/a.mkv",
      sizeBytes: 1,
      modifiedAtMs: 1,
      probe: {
        container: "mkv",
        formatName: "matroska,webm",
        durationSeconds: 100,
        startSeconds: 0,
        audio: [
          { index: 1, codec: "aac", channels: 2, title: "Director Commentary", default: true },
          { index: 2, codec: "aac", channels: 6, title: "English 5.1", default: false },
          { index: 3, codec: "aac", channels: 2, title: "English Stereo", default: true },
        ],
        subtitles: [],
        chapters: [],
      },
      subtitles: [],
    });

    assert.strictEqual(picked?.index, 3);
  });
});

const toolsLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "timing-estimator-data-" });

    return MediaTools.layer.pipe(Layer.provideMerge(testConfigLayer({ DATA_DIR: dataDir })));
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

/** Builds an ffmpeg audio filter expression emitting a 440Hz tone during `bursts` and silence elsewhere. */
const speechFilterExpr = (bursts: ReadonlyArray<TimeInterval>): string =>
  bursts
    .map(
      (item) => `between(t,${(item.startMs / 1000).toFixed(3)},${(item.endMs / 1000).toFixed(3)})`,
    )
    .join("+");

describe.skipIf(!hasFfmpeg)("timing estimator (real ffmpeg fixtures)", () => {
  layer(toolsLayer, { excludeTestServices: true })((scoped) => {
    scoped.effect(
      "aligns a shifted subtitle against real ffmpeg audio via silencedetect",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tools = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "timing-audio-" });
          const moviePath = join(root, "speech.mkv");

          // Generate a 48s MKV whose audio has tone bursts matching SPEECH_BURSTS and silence between.
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            `aevalsrc=exprs='0.5*sin(2*PI*440*t)*(${speechFilterExpr(SPEECH_BURSTS)})':s=16000:d=48`,
            "-c:a",
            "aac",
            moviePath,
          ]);

          const file: CheckedMediaFile = {
            fileId: MediaFileId.make("audio-fixture"),
            path: moviePath,
            sizeBytes: 100_000,
            modifiedAtMs: 1,
            probe: {
              container: "mkv",
              formatName: "matroska,webm",
              durationSeconds: 48,
              startSeconds: 0,
              audio: [
                {
                  index: 0,
                  codec: "aac",
                  channels: 1,
                  default: true,
                },
              ],
              subtitles: [],
              chapters: [],
            },
            subtitles: [],
          };

          // Candidate VTT is 2.8 seconds late => transform should recover offsetMs ≈ -2800.
          const lateVtt = buildVtt(
            SPEECH_BURSTS.map((item) => ({
              startMs: item.startMs + 2_800,
              endMs: item.endMs + 2_800,
            })),
          );

          const outcome = yield* estimateSubtitleTiming(file, lateVtt);

          assert.strictEqual(outcome.status, "estimated");

          if (outcome.status === "estimated") {
            assert.strictEqual(outcome.transform.source, "auto-audio");
            assert.isUndefined(outcome.transform.rateScale);
            assert.approximately(outcome.transform.offsetMs, -2_800, 150);
          }
        }).pipe(Effect.scoped),
      60_000,
    );

    scoped.effect(
      "aligns a PAL-drifted subtitle against a real embedded ASS reference track",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tools = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "timing-ref-" });
          const refAssPath = join(root, "ref.ass");
          const moviePath = join(root, "with-embedded-sub.mkv");

          const reference: ReadonlyArray<TimeInterval> = Array.from({ length: 12 }, (_, index) => {
            const startMs = 3_000 + index * 4_200 + (index % 2) * 350;

            return { startMs, endMs: startMs + 1_200 };
          });

          yield* fs.writeFileString(refAssPath, buildAss(reference));
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=16000:cl=mono:d=56",
            "-i",
            refAssPath,
            "-map",
            "0:a",
            "-map",
            "1:s",
            "-c:a",
            "aac",
            "-c:s",
            "copy",
            moviePath,
          ]);

          const file: CheckedMediaFile = {
            fileId: MediaFileId.make("ref-fixture"),
            path: moviePath,
            sizeBytes: 100_000,
            modifiedAtMs: 1,
            probe: {
              container: "mkv",
              formatName: "matroska,webm",
              durationSeconds: 56,
              startSeconds: 0,
              audio: [{ index: 0, codec: "aac", channels: 1, default: true }],
              subtitles: [
                {
                  index: 1,
                  codec: "ass",
                  kind: "text",
                  language: "eng",
                  default: true,
                  forced: false,
                  hearingImpaired: false,
                },
              ],
              chapters: [],
            },
            subtitles: [],
          };

          // Candidate VTT was authored for 25fps and shifted by -1500ms => true transform is
          // rateScale = 25/23.976 and offsetMs = +1500.
          const driftedVtt = buildVtt(
            reference.map((item) => ({
              startMs: Math.round((item.startMs - 1_500) / PAL_TO_NTSC),
              endMs: Math.round((item.endMs - 1_500) / PAL_TO_NTSC),
            })),
          );

          const outcome = yield* estimateSubtitleTiming(file, driftedVtt);

          assert.strictEqual(outcome.status, "estimated");

          if (outcome.status === "estimated") {
            assert.strictEqual(outcome.transform.source, "auto-reference");
            assert.approximately(outcome.transform.rateScale ?? 1, PAL_TO_NTSC, 0.0001);
            assert.approximately(outcome.transform.offsetMs, 1_500, 60);
          }
        }).pipe(Effect.scoped),
      60_000,
    );

    scoped.effect(
      "returns low-confidence for continuous non-silent audio",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tools = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "timing-noisy-" });
          const moviePath = join(root, "continuous.mkv");

          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=16000:duration=20",
            "-c:a",
            "aac",
            moviePath,
          ]);

          const file: CheckedMediaFile = {
            fileId: MediaFileId.make("noisy-fixture"),
            path: moviePath,
            sizeBytes: 50_000,
            modifiedAtMs: 1,
            probe: {
              container: "mkv",
              formatName: "matroska,webm",
              durationSeconds: 20,
              startSeconds: 0,
              audio: [{ index: 0, codec: "aac", channels: 1, default: true }],
              subtitles: [],
              chapters: [],
            },
            subtitles: [],
          };

          const outcome = yield* estimateSubtitleTiming(file, buildVtt(SPEECH_BURSTS.slice(0, 5)));

          assert.strictEqual(outcome.status, "low-confidence");
        }).pipe(Effect.scoped),
      60_000,
    );

    scoped.effect(
      "aligns a shifted subtitle against a real dvd_subtitle (VobSub) MKV without fabricating PAL drift",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tools = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "timing-vobsub-" });
          const concatList = join(root, "vobsub.txt");
          const moviePath = join(root, "vobsub-multi.mkv");

          // Repeat the 2-cue vobsub.mkv fixture (cues at 0s and 4s) with varied segment durations
          // so the MKV contains 12 non-periodic VobSub cues across ~60 seconds.
          const segmentDurations = [9.2, 11.4, 8.6, 12.1, 9.8, 10.0];

          const expectedCueStartsMs: Array<number> = [];
          let cursorSec = 0;

          for (const segSec of segmentDurations) {
            expectedCueStartsMs.push(Math.round(cursorSec * 1000));
            expectedCueStartsMs.push(Math.round((cursorSec + 4) * 1000));
            cursorSec += segSec;
          }

          yield* fs.writeFileString(
            concatList,
            segmentDurations
              .map((segSec) => `file '${VOBSUB_FIXTURE}'\nduration ${segSec.toFixed(1)}`)
              .join("\n") + "\n",
          );

          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            concatList,
            "-c:s",
            "copy",
            moviePath,
          ]);

          const file: CheckedMediaFile = {
            fileId: MediaFileId.make("vobsub-fixture"),
            path: moviePath,
            sizeBytes: 50_000,
            modifiedAtMs: 1,
            probe: {
              container: "mkv",
              formatName: "matroska,webm",
              durationSeconds: Math.ceil(cursorSec),
              startSeconds: 0,
              audio: [],
              subtitles: [
                {
                  index: 0,
                  codec: "dvd_subtitle",
                  kind: "bitmap",
                  language: "eng",
                  default: true,
                  forced: false,
                  hearingImpaired: false,
                },
              ],
              chapters: [],
            },
            subtitles: [],
          };

          // Candidate cues are 1500 ms early => true transform is pure offsetMs = +1500, no rateScale.
          const shiftedVtt = buildVtt(
            expectedCueStartsMs.flatMap((startMs) =>
              startMs >= 1_500
                ? [{ startMs: startMs - 1_500, endMs: startMs - 1_500 + 2_200 }]
                : [],
            ),
          );

          const outcome = yield* estimateSubtitleTiming(file, shiftedVtt);

          assert.strictEqual(outcome.status, "estimated");

          if (outcome.status === "estimated") {
            assert.strictEqual(outcome.transform.source, "auto-reference");
            assert.isUndefined(outcome.transform.rateScale);
            assert.approximately(outcome.transform.offsetMs, 1_500, 120);
          }
        }).pipe(Effect.scoped),
      60_000,
    );

    scoped.effect(
      "stays bounded on corrupt 999999999999-hour ASS lines and 1000-hour MKV PTS without throwing",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tools = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "timing-corrupt-" });
          const refAssPath = join(root, "corrupt.ass");
          const assMoviePath = join(root, "corrupt-ass.mkv");

          const assWithCorrupt = [
            buildAss(SPEECH_BURSTS),
            "Dialogue: 0,999999999999:00:00.00,999999999999:00:02.00,Default,,0,0,0,,Corrupt",
            "",
          ].join("\n");

          yield* fs.writeFileString(refAssPath, assWithCorrupt);
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=16000:cl=mono:d=50",
            "-i",
            refAssPath,
            "-map",
            "0:a",
            "-map",
            "1:s",
            "-c:a",
            "aac",
            "-c:s",
            "copy",
            assMoviePath,
          ]);

          const assFile: CheckedMediaFile = {
            fileId: MediaFileId.make("corrupt-ass-fixture"),
            path: assMoviePath,
            sizeBytes: 50_000,
            modifiedAtMs: 1,
            probe: {
              container: "mkv",
              formatName: "matroska,webm",
              durationSeconds: 50,
              startSeconds: 0,
              audio: [{ index: 0, codec: "aac", channels: 1, default: true }],
              subtitles: [
                {
                  index: 1,
                  codec: "ass",
                  kind: "text",
                  language: "eng",
                  default: true,
                  forced: false,
                  hearingImpaired: false,
                },
              ],
              chapters: [],
            },
            subtitles: [],
          };

          const shiftedVtt = buildVtt(
            SPEECH_BURSTS.map((item) => ({
              startMs: item.startMs - 1_200,
              endMs: item.endMs - 1_200,
            })),
          );

          const assOutcome = yield* estimateSubtitleTiming(assFile, shiftedVtt);

          assert.strictEqual(assOutcome.status, "low-confidence");

          // Also build an MKV carrying a 1000-hour VobSub packet PTS (3,600,000 s).
          const hugePtsPath = join(root, "huge-pts.mkv");

          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-itsoffset",
            "3600000",
            "-i",
            VOBSUB_FIXTURE,
            "-c:s",
            "copy",
            hugePtsPath,
          ]);

          const hugePtsFile: CheckedMediaFile = {
            fileId: MediaFileId.make("huge-pts-fixture"),
            path: hugePtsPath,
            sizeBytes: 5_000,
            modifiedAtMs: 1,
            probe: {
              container: "mkv",
              formatName: "matroska,webm",
              durationSeconds: 60,
              startSeconds: 0,
              audio: [],
              subtitles: [
                {
                  index: 0,
                  codec: "dvd_subtitle",
                  kind: "bitmap",
                  language: "eng",
                  default: true,
                  forced: false,
                  hearingImpaired: false,
                },
              ],
              chapters: [],
            },
            subtitles: [],
          };

          const hugePtsOutcome = yield* estimateSubtitleTiming(hugePtsFile, shiftedVtt);

          assert.strictEqual(hugePtsOutcome.status, "low-confidence");
        }).pipe(Effect.scoped),
      60_000,
    );

    scoped.effect(
      "filters SDH cues, attenuates low-frequency rumble via bandpass, and selects primary audio stream",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tools = yield* MediaTools.Service;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "timing-bandpass-" });
          const moviePath = join(root, "bandpass-multi-audio.mkv");

          // Stream 0: continuous 440Hz commentary track (should be skipped).
          // Stream 1: default dialogue track with 60Hz sub-bass rumble + 440Hz speech bursts.
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=16000:duration=48",
            "-f",
            "lavfi",
            "-i",
            `aevalsrc=exprs='0.18*sin(2*PI*60*t)+0.5*sin(2*PI*440*t)*(${speechFilterExpr(SPEECH_BURSTS)})':s=16000:d=48`,
            "-map",
            "0:a",
            "-map",
            "1:a",
            "-c:a",
            "aac",
            moviePath,
          ]);

          const file: CheckedMediaFile = {
            fileId: MediaFileId.make("bandpass-fixture"),
            path: moviePath,
            sizeBytes: 100_000,
            modifiedAtMs: 1,
            probe: {
              container: "mkv",
              formatName: "matroska,webm",
              durationSeconds: 48,
              startSeconds: 0,
              audio: [
                {
                  index: 0,
                  codec: "aac",
                  channels: 1,
                  title: "Director Commentary",
                  default: false,
                },
                {
                  index: 1,
                  codec: "aac",
                  channels: 1,
                  title: "English",
                  default: true,
                },
              ],
              subtitles: [],
              chapters: [],
            },
            subtitles: [],
          };

          // Mix non-dialogue SDH cues into silent gaps alongside +2200ms late spoken cues.
          const vttWithSdh = [
            "WEBVTT",
            "",
            "00:00:00.500 --> 00:00:02.000",
            "[dramatic music]",
            "",
            "00:00:05.000 --> 00:00:06.500",
            "♪ Theme song playing ♪",
            "",
            "00:00:14.000 --> 00:00:15.500",
            "(laughter)",
            "",
            ...SPEECH_BURSTS.flatMap((item, index) => [
              `${formatWebVttTimestampMs(item.startMs + 2_200)} --> ${formatWebVttTimestampMs(item.endMs + 2_200)}`,
              `Spoken line ${String(index + 1)}`,
              "",
            ]),
          ].join("\n");

          const outcome = yield* estimateSubtitleTiming(file, vttWithSdh);

          assert.strictEqual(outcome.status, "estimated");

          if (outcome.status === "estimated") {
            assert.strictEqual(outcome.transform.source, "auto-audio");
            assert.isUndefined(outcome.transform.rateScale);
            assert.approximately(outcome.transform.offsetMs, -2_200, 150);
          }
        }).pipe(Effect.scoped),
      60_000,
    );
  });
});
