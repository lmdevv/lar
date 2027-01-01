import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { MediaFileId } from "@lar-media/contracts/ids";
import { Context, Duration, Effect, FileSystem, Layer, Path, Ref } from "effect";
import { TestClock } from "effect/testing";

import * as MediaConfig from "../media-config.ts";
import { probeFile } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { type ActivityInterval, FRAMERATE_RATIOS } from "./signal-align.ts";
import { formatVttTimestamp, parseWebVttCues, syncWebVtt } from "./subtitle-sync.ts";

const hasFfmpeg = await ffmpegAvailable();

/** Non-periodic speech schedule over ~75 seconds so FFT correlation peaks sharply. */
const SPEECH_INTERVALS: ReadonlyArray<ActivityInterval> = [
  { startMs: 4200, endMs: 6000 },
  { startMs: 8100, endMs: 10_400 },
  { startMs: 13_600, endMs: 15_200 },
  { startMs: 17_000, endMs: 19_800 },
  { startMs: 22_900, endMs: 24_700 },
  { startMs: 28_400, endMs: 31_100 },
  { startMs: 33_200, endMs: 35_000 },
  { startMs: 39_100, endMs: 41_900 },
  { startMs: 44_300, endMs: 46_000 },
  { startMs: 49_800, endMs: 52_500 },
  { startMs: 55_100, endMs: 57_300 },
  { startMs: 60_600, endMs: 63_200 },
  { startMs: 66_400, endMs: 68_100 },
  { startMs: 70_500, endMs: 72_800 },
];

const buildVtt = (intervals: ReadonlyArray<ActivityInterval>, prefix = "Line"): string =>
  [
    "WEBVTT",
    "",
    "00:00:00.500 --> 00:00:01.800",
    "[music playing]",
    "",
    ...intervals.flatMap((cue, index) => [
      `${formatVttTimestamp(cue.startMs)} --> ${formatVttTimestamp(cue.endMs)}`,
      `${prefix} ${String(index + 1)}`,
      "",
    ]),
  ].join("\n");

const buildSrt = (intervals: ReadonlyArray<ActivityInterval>): string =>
  intervals
    .map((cue, index) => {
      const start = formatVttTimestamp(cue.startMs).replace(".", ",");
      const end = formatVttTimestamp(cue.endMs).replace(".", ",");

      return `${String(index + 1)}\n${start} --> ${end}\nEmbedded dialogue ${String(index + 1)}\n`;
    })
    .join("\n");

/**
 * Generates a mono 16 kHz WAV with speech-band (650 Hz + 1150 Hz) bursts during `intervals` and
 * low-frequency rumble (70 Hz) everywhere so Tier 2 bandpass filtering (`highpass=f=250`) is tested.
 */
const writeSpeechBurstWav = (
  path: string,
  durationSec: number,
  intervals: ReadonlyArray<ActivityInterval>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sampleRate = 16_000;
    const numSamples = Math.ceil(durationSec * sampleRate);
    const dataBytes = numSamples * 2;
    const buffer = new Uint8Array(44 + dataBytes);
    const view = new DataView(buffer.buffer);

    const writeAscii = (offset: number, text: string): void => {
      for (let i = 0; i < text.length; i += 1) buffer[offset + i] = text.charCodeAt(i);
    };

    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + dataBytes, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, "data");
    view.setUint32(40, dataBytes, true);

    const active = new Uint8Array(numSamples);

    for (const cue of intervals) {
      const startSample = Math.max(0, Math.floor((cue.startMs / 1000) * sampleRate));
      const endSample = Math.min(numSamples, Math.ceil((cue.endMs / 1000) * sampleRate));

      for (let i = startSample; i < endSample; i += 1) active[i] = 1;
    }

    for (let i = 0; i < numSamples; i += 1) {
      const t = i / sampleRate;
      // Constant sub-band rumble (70 Hz) that must be attenuated by `highpass=f=250`.
      let sample = 0.08 * Math.sin(2 * Math.PI * 70 * t);

      if (active[i] === 1) {
        const mod = 0.65 + 0.35 * Math.sin(2 * Math.PI * 6 * t);

        sample +=
          mod *
          (0.35 * Math.sin(2 * Math.PI * 520 * t) +
            0.25 * Math.sin(2 * Math.PI * 1180 * t) +
            0.12 * Math.sin(2 * Math.PI * 2150 * t));
      }

      const clamped = Math.max(-1, Math.min(1, sample));

      view.setInt16(44 + i * 2, Math.round(clamped * 32_767), true);
    }

    yield* fs.writeFile(path, buffer);
  });

const toolsIn = (dataDir: string) =>
  Layer.build(
    MediaTools.layer.pipe(
      Layer.provideMerge(testConfigLayer({ DATA_DIR: dataDir })),
      Layer.provide(NodeServices.layer),
    ),
  );

describe.skipIf(!hasFfmpeg)("SubtitleSync real ffmpeg integration", { timeout: 60_000 }, () => {
  layer(NodeServices.layer)((it) => {
    it.effect(
      "Tier 1 aligns a foreign-language shifted subtitle against an embedded MKV subtitle track",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "media-sync-tier1-" });
          const context = yield* toolsIn(path.join(dir, "data"));
          const tools = Context.get(context, MediaTools.Service);
          const config = Context.get(context, MediaConfig.Service);

          const srtPath = path.join(dir, "embedded.srt");
          const mkvPath = path.join(dir, "movie.mkv");

          yield* fs.writeFileString(srtPath, buildSrt(SPEECH_INTERVALS));

          // Mux real silent video + audio + embedded SRT subtitle into an MKV container.
          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=2:d=76",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=8000:cl=mono:d=76",
            "-i",
            srtPath,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-map",
            "2:s:0",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-c:s",
            "srt",
            "-shortest",
            mkvPath,
          ]);

          const probed = yield* probeFile(mkvPath).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          const stat = yield* fs.stat(mkvPath);

          const checked: CheckedMediaFile = {
            fileId: MediaFileId.make("file-tier1"),
            path: mkvPath,
            sizeBytes: Number(stat.size),
            modifiedAtMs: 1,
            probe: probed,
            subtitles: [],
          };

          const shifted = SPEECH_INTERVALS.map((cue) => ({
            startMs: cue.startMs - 2750,
            endMs: cue.endMs - 2750,
          }));

          const vtt = buildVtt(shifted, "Sous-titre");

          const outcome = yield* syncWebVtt(checked, vtt).pipe(
            Effect.provideService(MediaTools.Service, tools),
            Effect.provideService(MediaConfig.Service, config),
          );

          assert.strictEqual(outcome.status, "aligned");
          assert.strictEqual(outcome.method, "embedded-subtitle");
          assert.closeTo(outcome.offsetMs, 2750, 50);

          const retimedDialogue = parseWebVttCues(outcome.vtt).filter((cue) => !cue.sdh);

          assert.strictEqual(retimedDialogue.length, SPEECH_INTERVALS.length);
          assert.closeTo(retimedDialogue[0]?.startMs ?? 0, SPEECH_INTERVALS[0]?.startMs ?? 0, 50);
        }),
    );

    it.effect(
      "Tier 1 falls through unusable or low-confidence first embedded track to align against a later embedded candidate",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "media-sync-tier1-fallback-" });
          const context = yield* toolsIn(path.join(dir, "data"));
          const tools = Context.get(context, MediaTools.Service);
          const config = Context.get(context, MediaConfig.Service);

          const badSrtPath = path.join(dir, "uncorrelated.srt");
          const goodSrtPath = path.join(dir, "good.srt");
          const mkvPath = path.join(dir, "multi-subs.mkv");

          // First embedded track has uncorrelated commentary timings; second has true dialogue.
          const commentaryIntervals: ReadonlyArray<ActivityInterval> = Array.from(
            { length: 14 },
            (_, i) => ({
              startMs: 500 + i * 5200,
              endMs: 1400 + i * 5200,
            }),
          );

          yield* fs.writeFileString(badSrtPath, buildSrt(commentaryIntervals));
          yield* fs.writeFileString(goodSrtPath, buildSrt(SPEECH_INTERVALS));

          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=2:d=76",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=8000:cl=mono:d=76",
            "-i",
            badSrtPath,
            "-i",
            goodSrtPath,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-map",
            "2:s:0",
            "-map",
            "3:s:0",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-c:s",
            "srt",
            "-disposition:s:0",
            "default",
            "-metadata:s:s:0",
            "language=eng",
            "-metadata:s:s:1",
            "language=spa",
            "-shortest",
            mkvPath,
          ]);

          const probed = yield* probeFile(mkvPath).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          const stat = yield* fs.stat(mkvPath);

          const checked: CheckedMediaFile = {
            fileId: MediaFileId.make("file-tier1-fallback"),
            path: mkvPath,
            sizeBytes: Number(stat.size),
            modifiedAtMs: 1,
            probe: probed,
            subtitles: [],
          };

          const shifted = SPEECH_INTERVALS.map((cue) => ({
            startMs: cue.startMs - 2100,
            endMs: cue.endMs - 2100,
          }));

          const outcome = yield* syncWebVtt(checked, buildVtt(shifted)).pipe(
            Effect.provideService(MediaTools.Service, tools),
            Effect.provideService(MediaConfig.Service, config),
          );

          assert.strictEqual(outcome.status, "aligned");
          assert.strictEqual(outcome.method, "embedded-subtitle");
          assert.closeTo(outcome.offsetMs, 2100, 60);
        }),
    );

    it.effect(
      "Tier 2 aligns offset, PAL drift, and mid-file cut against real ffmpeg speech-band audio and rejects uncorrelated tracks",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "media-sync-tier2-" });
          const context = yield* toolsIn(path.join(dir, "data"));
          const tools = Context.get(context, MediaTools.Service);
          const config = Context.get(context, MediaConfig.Service);

          const wavPath = path.join(dir, "speech.wav");
          const mp4Path = path.join(dir, "movie.mp4");

          yield* writeSpeechBurstWav(wavPath, 76, SPEECH_INTERVALS);

          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=2:d=76",
            "-i",
            wavPath,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-b:a",
            "64k",
            "-shortest",
            mp4Path,
          ]);

          const probed = yield* probeFile(mp4Path).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          const stat = yield* fs.stat(mp4Path);

          const checked: CheckedMediaFile = {
            fileId: MediaFileId.make("file-tier2"),
            path: mp4Path,
            sizeBytes: Number(stat.size),
            modifiedAtMs: 1,
            probe: probed,
            subtitles: [],
          };

          const runSync = (vtt: string) =>
            syncWebVtt(checked, vtt).pipe(
              Effect.provideService(MediaTools.Service, tools),
              Effect.provideService(MediaConfig.Service, config),
            );

          // 1. Constant offset (+3200 ms)
          const offsetVtt = buildVtt(
            SPEECH_INTERVALS.map((cue) => ({
              startMs: cue.startMs - 3200,
              endMs: cue.endMs - 3200,
            })),
          );

          const offsetOutcome = yield* runSync(offsetVtt);

          assert.strictEqual(offsetOutcome.status, "aligned");
          assert.strictEqual(offsetOutcome.method, "audio-vad");
          assert.closeTo(offsetOutcome.offsetMs, 3200, 120);

          // 2. PAL 25 fps -> NTSC 23.976 fps linear framerate drift
          const palToNtsc = FRAMERATE_RATIOS[1] ?? 25 / (24_000 / 1001);

          const driftedVtt = buildVtt(
            SPEECH_INTERVALS.map((cue) => ({
              startMs: Math.round((cue.startMs - 1400) / palToNtsc),
              endMs: Math.round((cue.endMs - 1400) / palToNtsc),
            })),
          );

          const driftOutcome = yield* runSync(driftedVtt);

          assert.strictEqual(driftOutcome.status, "aligned");
          assert.strictEqual(driftOutcome.method, "audio-vad");
          assert.closeTo(driftOutcome.rateScale, palToNtsc, 1e-4);
          assert.closeTo(driftOutcome.offsetMs, 1400, 140);

          // 3. Mid-file cut (first half at 0 ms, second half shifted by -5500 ms so true offset is +5500 ms)
          const splitVtt = buildVtt(
            SPEECH_INTERVALS.map((cue, index) => ({
              startMs: index < 7 ? cue.startMs : cue.startMs - 5500,
              endMs: index < 7 ? cue.endMs : cue.endMs - 5500,
            })),
          );

          const splitOutcome = yield* runSync(splitVtt);

          assert.strictEqual(splitOutcome.status, "aligned");
          assert.strictEqual(splitOutcome.method, "audio-vad");
          assert.isAtLeast(splitOutcome.splits.length, 2);
          assert.closeTo(splitOutcome.splits[0]?.offsetMs ?? 999, 0, 140);
          assert.closeTo(splitOutcome.splits.at(-1)?.offsetMs ?? 0, 5500, 160);

          // 4. Already synced
          const syncedOutcome = yield* runSync(buildVtt(SPEECH_INTERVALS));

          assert.strictEqual(syncedOutcome.status, "already-synced");
          assert.strictEqual(syncedOutcome.offsetMs, 0);

          // 5. Uncorrelated cues cleanly rejected
          const unrelatedVtt = buildVtt(
            Array.from({ length: 14 }, (_, i) => ({
              startMs: 500 + i * 5200,
              endMs: 1400 + i * 5200,
            })),
          );

          const rejected = yield* runSync(unrelatedVtt);

          assert.strictEqual(rejected.status, "skipped-low-confidence");
          assert.strictEqual(rejected.vtt, unrelatedVtt);

          // 6. allowAudioFallback: false skips Tier 2 audio VAD
          const skippedAudio = yield* syncWebVtt(checked, offsetVtt, {
            allowAudioFallback: false,
          }).pipe(
            Effect.provideService(MediaTools.Service, tools),
            Effect.provideService(MediaConfig.Service, config),
          );

          assert.strictEqual(skippedAudio.status, "skipped-low-confidence");
          assert.strictEqual(skippedAudio.method, "none");
          assert.strictEqual(skippedAudio.vtt, offsetVtt);
        }),
    );

    it.effect(
      "Tier 1 caps embedded subtitle scans at 3 top-ranked tracks on 6+ track MKVs and enforces a shared Tier 1 deadline",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "media-sync-tier1-cap-" });
          const context = yield* toolsIn(path.join(dir, "data"));
          const tools = Context.get(context, MediaTools.Service);
          const config = Context.get(context, MediaConfig.Service);

          const commentaryIntervals: ReadonlyArray<ActivityInterval> = Array.from(
            { length: 14 },
            (_, i) => ({
              startMs: 500 + i * 5200,
              endMs: 1400 + i * 5200,
            }),
          );

          const badSrtPath = path.join(dir, "uncorrelated.srt");
          const goodSrtPath = path.join(dir, "good.srt");
          const mkvPath = path.join(dir, "six-subs.mkv");

          yield* fs.writeFileString(badSrtPath, buildSrt(commentaryIntervals));
          yield* fs.writeFileString(goodSrtPath, buildSrt(SPEECH_INTERVALS));

          // Mux 6 embedded SRT tracks: tracks 0..4 are uncorrelated, track 5 (lowest preference) matches SPEECH_INTERVALS.
          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=2:d=76",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=8000:cl=mono:d=76",
            "-i",
            badSrtPath,
            "-i",
            badSrtPath,
            "-i",
            badSrtPath,
            "-i",
            badSrtPath,
            "-i",
            badSrtPath,
            "-i",
            goodSrtPath,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-map",
            "2:s:0",
            "-map",
            "3:s:0",
            "-map",
            "4:s:0",
            "-map",
            "5:s:0",
            "-map",
            "6:s:0",
            "-map",
            "7:s:0",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-c:s",
            "srt",
            "-disposition:s:0",
            "default",
            "-metadata:s:s:0",
            "language=eng",
            "-metadata:s:s:1",
            "language=eng",
            "-metadata:s:s:2",
            "language=eng",
            "-metadata:s:s:3",
            "language=fra",
            "-metadata:s:s:4",
            "language=deu",
            "-disposition:s:5",
            "hearing_impaired",
            "-metadata:s:s:5",
            "language=spa",
            "-shortest",
            mkvPath,
          ]);

          const probed = yield* probeFile(mkvPath).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          assert.strictEqual(probed.subtitles.length, 6);

          const stat = yield* fs.stat(mkvPath);

          const checked: CheckedMediaFile = {
            fileId: MediaFileId.make("file-tier1-cap"),
            path: mkvPath,
            sizeBytes: Number(stat.size),
            modifiedAtMs: 1,
            probe: probed,
            subtitles: [],
          };

          const shifted = SPEECH_INTERVALS.map((cue) => ({
            startMs: cue.startMs - 2100,
            endMs: cue.endMs - 2100,
          }));

          const probedMaps = yield* Ref.make<ReadonlyArray<string>>([]);

          const recordingTools = MediaTools.Service.of({
            ...tools,
            startFfmpegPiped: (args, onStdout, options) => {
              const mapIndex = args.indexOf("-map");
              const mapped = mapIndex >= 0 ? args[mapIndex + 1] : undefined;

              return Ref.update(probedMaps, (seen) =>
                mapped === undefined ? seen : [...seen, mapped],
              ).pipe(Effect.andThen(tools.startFfmpegPiped(args, onStdout, options)));
            },
          });

          const outcome = yield* syncWebVtt(checked, buildVtt(shifted), {
            allowAudioFallback: false,
          }).pipe(
            Effect.provideService(MediaTools.Service, recordingTools),
            Effect.provideService(MediaConfig.Service, config),
          );

          const maps = yield* Ref.get(probedMaps);

          assert.strictEqual(maps.length, 3);
          assert.strictEqual(outcome.status, "skipped-low-confidence");
          assert.strictEqual(outcome.method, "none");

          // Shared Tier 1 deadline (capped at 45s even when fileScanTimeout is larger):
          // exhausting the budget on candidate 1 prevents probing candidates 2 and 3.
          const deadlineMaps = yield* Ref.make<ReadonlyArray<string>>([]);

          const slowFirstTools = MediaTools.Service.of({
            ...tools,
            startFfmpegPiped: (args, onStdout, options) => {
              const mapIndex = args.indexOf("-map");
              const mapped = mapIndex >= 0 ? args[mapIndex + 1] : undefined;

              return Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(deadlineMaps, (seen) =>
                  mapped === undefined ? seen : [...seen, mapped],
                );

                if (count.length === 1) {
                  yield* TestClock.adjust(Duration.seconds(46));
                }

                return yield* tools.startFfmpegPiped(args, onStdout, options);
              });
            },
          });

          const deadlineOutcome = yield* syncWebVtt(checked, buildVtt(shifted), {
            allowAudioFallback: false,
          }).pipe(
            Effect.provideService(MediaTools.Service, slowFirstTools),
            Effect.provideService(MediaConfig.Service, {
              ...config,
              fileScanTimeout: Duration.seconds(60),
            }),
          );

          assert.strictEqual((yield* Ref.get(deadlineMaps)).length, 1);
          assert.strictEqual(deadlineOutcome.status, "skipped-low-confidence");
        }),
    );
  });
});
