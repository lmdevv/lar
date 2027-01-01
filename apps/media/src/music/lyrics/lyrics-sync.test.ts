import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import {
  type LrclibLyricSet,
  LrclibOrigin,
  LyricBody,
  type LyricLine,
} from "@lar-media/contracts/models/music";
import { Array as Arr, Context, Effect, FileSystem, Layer, Path } from "effect";

import * as MediaTools from "../../media/media-tools.ts";
import type { ActivityInterval } from "../../subtitles/signal-align.ts";
import { ffmpegAvailable } from "../../testing/fixture-library.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import {
  lyricLineIntervals,
  shiftSyncedLines,
  shiftSyncedSets,
  syncLrclibSets,
} from "./lyrics-sync.ts";

const hasFfmpeg = await ffmpegAvailable();

/** Non-periodic vocal phrase timings over ~52 seconds. */
const VOCAL_INTERVALS: ReadonlyArray<ActivityInterval> = [
  { startMs: 4000, endMs: 6200 },
  { startMs: 8300, endMs: 10_600 },
  { startMs: 14_100, endMs: 16_000 },
  { startMs: 18_400, endMs: 21_200 },
  { startMs: 24_700, endMs: 26_900 },
  { startMs: 30_500, endMs: 33_100 },
  { startMs: 35_400, endMs: 37_500 },
  { startMs: 41_200, endMs: 44_000 },
  { startMs: 46_600, endMs: 49_100 },
];

/**
 * Writes a stereo 16 kHz WAV with center-panned vocal-band tones (380 + 920 Hz) during
 * `intervals` and constant low-frequency sub-bass (80 Hz) so vocal bandpass + center downmix
 * is exercised end-to-end.
 */
const writeStereoVocalWav = (
  filePath: string,
  durationSec: number,
  intervals: ReadonlyArray<ActivityInterval>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sampleRate = 16_000;
    const channels = 2;
    const numFrames = Math.ceil(durationSec * sampleRate);
    const dataBytes = numFrames * channels * 2;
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
    view.setUint16(22, channels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * channels * 2, true);
    view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true);
    writeAscii(36, "data");
    view.setUint32(40, dataBytes, true);

    const active = new Uint8Array(numFrames);

    for (const cue of intervals) {
      const start = Math.max(0, Math.floor((cue.startMs / 1000) * sampleRate));
      const end = Math.min(numFrames, Math.ceil((cue.endMs / 1000) * sampleRate));

      for (let i = start; i < end; i += 1) active[i] = 1;
    }

    for (let i = 0; i < numFrames; i += 1) {
      const t = i / sampleRate;
      const bass = 0.09 * Math.sin(2 * Math.PI * 80 * t);
      // Out-of-phase stereo instrument cancels in center downmix `(L + R) / 2`.
      const stereoPad = 0.14 * Math.sin(2 * Math.PI * 740 * t);
      let vocal = 0;

      if (active[i] === 1) {
        const vibrato = 0.7 + 0.3 * Math.sin(2 * Math.PI * 5 * t);

        vocal =
          vibrato *
          (0.36 * Math.sin(2 * Math.PI * 440 * t) + 0.24 * Math.sin(2 * Math.PI * 1050 * t));
      }

      const left = Math.max(-1, Math.min(1, bass + stereoPad + vocal));
      const right = Math.max(-1, Math.min(1, bass - stereoPad + vocal));
      const base = 44 + i * 4;

      view.setInt16(base, Math.round(left * 32_767), true);
      view.setInt16(base + 2, Math.round(right * 32_767), true);
    }

    yield* fs.writeFile(filePath, buffer);
  });

const makeLines = (
  intervals: ReadonlyArray<ActivityInterval>,
  shiftMs: number,
): Arr.NonEmptyReadonlyArray<LyricLine> => {
  const mapped = intervals.map((cue, index): LyricLine => {
    const startMs = Math.max(0, cue.startMs + shiftMs);
    const endMs = Math.max(startMs + 400, cue.endMs + shiftMs);
    const midMs = Math.round((startMs + endMs) / 2);

    return {
      text: `Verse line ${String(index + 1)}`,
      startMs,
      endMs,
      words: [
        { text: "Verse ", startMs, endMs: midMs },
        { text: `line ${String(index + 1)}`, startMs: midMs, endMs },
      ],
      voice: null,
    };
  });

  if (!Arr.isReadonlyArrayNonEmpty(mapped)) throw new Error("expected non-empty intervals");

  return mapped;
};

const makeSets = (
  lines: Arr.NonEmptyReadonlyArray<LyricLine>,
): Arr.NonEmptyReadonlyArray<LrclibLyricSet> => [
  {
    kind: "main",
    lang: null,
    origin: LrclibOrigin.make({ recordId: 77 }),
    body: LyricBody.cases.Synced.make({ lines }),
  },
];

describe("lyrics-sync unit helpers", () => {
  it("shifts line startMs, endMs, and words while preserving invariants and skipping Plain sets", () => {
    const lines = makeLines(VOCAL_INTERVALS.slice(0, 3), 0);
    const shiftedForward = shiftSyncedLines(lines, 1250);

    assert.strictEqual(shiftedForward[0].startMs, 5250);
    assert.strictEqual(shiftedForward[0].endMs, 7450);
    assert.strictEqual(shiftedForward[0].words?.[0]?.startMs, 5250);
    assert.strictEqual(shiftedForward[0].words?.[1]?.endMs, 7450);

    // Negative shift clamping near 0 keeps words inside `[startMs, endMs]`.
    const shiftedEarly = shiftSyncedLines(lines, -4500);

    assert.strictEqual(shiftedEarly[0].startMs, 0);
    assert.strictEqual(shiftedEarly[0].endMs, 1700);
    assert.strictEqual(shiftedEarly[0].words?.[0]?.startMs, 0);

    const mixed: Arr.NonEmptyReadonlyArray<LrclibLyricSet> = [
      ...makeSets(lines),
      {
        kind: "translation",
        lang: null,
        origin: LrclibOrigin.make({ recordId: 77 }),
        body: LyricBody.cases.Plain.make({ text: "Plain translation" }),
      },
    ];

    const shiftedSets = shiftSyncedSets(mixed, 500);
    const second = shiftedSets[1];

    assert.isDefined(second);
    assert.isTrue(LyricBody.guards.Plain(second.body));

    assert.strictEqual(lyricLineIntervals(lines).length, 3);
  });
});

describe.skipIf(!hasFfmpeg)("LyricsSync real ffmpeg integration", { timeout: 60_000 }, () => {
  layer(NodeServices.layer)((effectIt) => {
    effectIt.effect(
      "aligns positive and negative shifted LRCLIB lyrics to vocal-band audio and rejects uncorrelated lyrics",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "media-lyrics-sync-" });
          const wavPath = path.join(dir, "song.wav");

          yield* writeStereoVocalWav(wavPath, 54, VOCAL_INTERVALS);

          const toolsCtx = yield* Layer.build(
            MediaTools.layer.pipe(
              Layer.provide(testConfigLayer({ DATA_DIR: path.join(dir, "data") })),
              Layer.provide(NodeServices.layer),
            ),
          );

          const tools = Context.get(toolsCtx, MediaTools.Service);

          // 1. Lyrics are 2400 ms early -> aligner shifts forward by +2400 ms.
          const earlySets = makeSets(makeLines(VOCAL_INTERVALS, -2400));

          const earlyOutcome = yield* syncLrclibSets(wavPath, earlySets).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          assert.strictEqual(earlyOutcome.alignment.status, "aligned");
          assert.closeTo(earlyOutcome.alignment.offsetMs, 2400, 120);

          const syncedBody = earlyOutcome.sets[0].body;

          assert.isTrue(LyricBody.guards.Synced(syncedBody));

          if (LyricBody.guards.Synced(syncedBody)) {
            assert.closeTo(syncedBody.lines[0].startMs, VOCAL_INTERVALS[0]?.startMs ?? 0, 120);
            assert.closeTo(
              syncedBody.lines[0].words?.[0]?.startMs ?? 0,
              VOCAL_INTERVALS[0]?.startMs ?? 0,
              120,
            );
          }

          // 2. Lyrics are 1900 ms late -> aligner shifts back by -1900 ms.
          const lateSets = makeSets(makeLines(VOCAL_INTERVALS, 1900));

          const lateOutcome = yield* syncLrclibSets(wavPath, lateSets).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          assert.strictEqual(lateOutcome.alignment.status, "aligned");
          assert.closeTo(lateOutcome.alignment.offsetMs, -1900, 120);

          // 3. Already synced lyrics (within < 150 ms) are left untouched.
          const alreadySets = makeSets(makeLines(VOCAL_INTERVALS, 40));

          const alreadyOutcome = yield* syncLrclibSets(wavPath, alreadySets).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          assert.strictEqual(alreadyOutcome.alignment.status, "already-synced");
          assert.deepStrictEqual(alreadyOutcome.sets, alreadySets);

          // 4. Uncorrelated lyrics are rejected cleanly with original timestamps preserved.
          const unrelatedIntervals: ReadonlyArray<ActivityInterval> = Array.from(
            { length: 9 },
            (_, i) => ({
              startMs: 700 + i * 5700,
              endMs: 1600 + i * 5700,
            }),
          );

          const unrelatedSets = makeSets(makeLines(unrelatedIntervals, 0));

          const rejected = yield* syncLrclibSets(wavPath, unrelatedSets).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          assert.strictEqual(rejected.alignment.status, "skipped-low-confidence");
          assert.deepStrictEqual(rejected.sets, unrelatedSets);
        }),
    );
  });
});
