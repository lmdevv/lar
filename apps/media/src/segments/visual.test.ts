import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { MediaFileId } from "@lar-media/contracts/ids";
import { TrickplayManifest, trickplayVersion } from "@lar-media/contracts/trickplay";
import { Duration, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";

import { probeFile } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { generate } from "../trickplay/trickplay-generator.ts";
import * as TrickplayStore from "../trickplay/trickplay-store.ts";
import { detectVisual } from "./visual.ts";

const hasFfmpeg = await ffmpegAvailable();

const testLayer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dataDir = yield* fs.makeTempDirectoryScoped().pipe(Effect.orDie);

    return Layer.mergeAll(TrickplayStore.layer, MediaTools.layer).pipe(
      Layer.provide(testConfigLayer({ DATA_DIR: dataDir })),
    );
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const clip = Effect.fn(function* (id: string, scenes: readonly string[]) {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped();
  const output = path.join(folder, `${id}.mkv`);

  yield* tools.ffmpeg([
    "-nostdin",
    "-v",
    "error",
    ...scenes.flatMap((scene) => ["-f", "lavfi", "-i", scene]),
    "-filter_complex",
    `concat=n=${String(scenes.length)}:v=1:a=0`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-g",
    "4",
    output,
  ]);

  const info = yield* fs.stat(output);

  return {
    fileId: MediaFileId.make(id),
    path: output,
    sizeBytes: Number(info.size),
    modifiedAtMs: 1_760_000_000_000,
    probe: yield* probeFile(output),
    subtitles: [],
  } satisfies CheckedMediaFile;
});

const thumbnails = Effect.fn(function* (file: CheckedMediaFile) {
  const store = yield* TrickplayStore.Service;
  const version = trickplayVersion(file.sizeBytes, file.modifiedAtMs);

  yield* store.publish(file.fileId, version, (folder) =>
    generate(file, version, Duration.seconds(10), folder),
  );

  return Option.getOrThrow(yield* store.find(file.fileId, version, "manifest.json"));
});

const scene = (seconds: number) => `testsrc2=s=256x144:r=4:d=${String(seconds)}`;

const black = (seconds: number) => `color=c=black:s=256x144:r=4:d=${String(seconds)}`;

const text = (line: string, y: string) =>
  `drawtext=text='${line}':x=(w-text_w)/2:y='${y}':fontcolor=white:fontsize=13`;

const card = (seconds: number) =>
  [black(seconds), text("PRODUCERS", "42"), text("Ada and Rowan", "72")].join(",");

const illustrated = (seconds: number, role: string, name: string) =>
  [
    `color=c=white:s=256x144:r=4:d=${String(seconds)}`,
    "drawbox=x=12:y=37:w=56:h=70:color=blue:t=fill",
    `drawtext=text='${role}':x=170-text_w/2:y=46:fontcolor=black:fontsize=11`,
    `drawtext=text='${name}':x=170-text_w/2:y=72:fontcolor=black:fontsize=13`,
  ].join(",");

const roll = (seconds: number) =>
  [
    black(seconds),
    ...["DIRECTED BY", "Emery Dan", "CAMERA", "Jules Wade", "EDITOR", "Nel Rowe"].map((line, i) =>
      text(line, `mod(${String(3600 + i * 30)}-12*t,180)-16`),
    ),
  ].join(",");

describe.skipIf(!hasFfmpeg)("visual credits", () => {
  layer(testLayer, { excludeTestServices: true })((it) => {
    it.effect(
      "offers changing illustrated credits up to the returning scene with or without thumbnails",
      () =>
        Effect.gen(function* () {
          const file = yield* clip("illustrated", [
            scene(88),
            illustrated(8, "THE FOLLOWING DAY", "Back at the harbour"),
            illustrated(2, "ART DIRECTION", "Coral Green"),
            illustrated(2, "CASTING", "Robin Meadow"),
            illustrated(2, "COSTUMES", "Dawn Silva"),
            illustrated(2, "EDITING", "Emery Dan"),
            illustrated(2, "SOUND DESIGN", "Kai Almond"),
            illustrated(2, "ANIMATION", "Juniper High"),
            illustrated(2, "STORYBOARDS", "Rowan North"),
            illustrated(2, "PRODUCERS", "Jules Wade"),
            scene(8),
          ]);

          const segments = yield* detectVisual(file, 120_000);

          assert.deepStrictEqual(segments, [
            {
              kind: "credits",
              source: "visual",
              startMs: 96_000,
              endMs: 111_500,
              final: false,
              confidence: 0.72,
            },
          ]);

          yield* thumbnails(file);
          assert.deepStrictEqual(yield* detectVisual(file, 120_000), segments);
          assert.deepStrictEqual(
            yield* detectVisual(file, 120_000, { creditChapterStartMs: 96_000, stingerHint: true }),
            [],
          );
        }),
      30_000,
    );

    it.effect(
      "ignores illustrated slides held for reading",
      () =>
        Effect.gen(function* () {
          const file = yield* clip("lesson", [
            scene(90),
            illustrated(10, "INTRODUCTION", "What we learned"),
            illustrated(10, "DISCUSSION", "Review questions"),
            illustrated(10, "RESOURCES", "Further reading"),
          ]);

          assert.deepStrictEqual(yield* detectVisual(file, 120_000), []);
        }),
      30_000,
    );

    it.effect(
      "protects a scene between thumbnails and another after the last thumbnail",
      () =>
        Effect.gen(function* () {
          const file = yield* clip("stingers", [
            scene(131),
            card(12),
            scene(3),
            roll(27),
            scene(7),
          ]);

          yield* thumbnails(file);

          const segments = yield* detectVisual(file, 180_000);

          assert.deepStrictEqual(segments, [
            {
              kind: "credits",
              source: "visual",
              startMs: 131_000,
              endMs: 142_500,
              final: false,
              confidence: 0.72,
            },
            {
              kind: "credits",
              source: "visual",
              startMs: 146_000,
              endMs: 172_500,
              final: false,
              confidence: 0.92,
            },
          ]);
        }),
      30_000,
    );

    it.effect(
      "checks between the last thumbnails when the catalog suggests a scene",
      () =>
        Effect.gen(function* () {
          const file = yield* clip("hidden", [scene(81), card(9), scene(10)]);

          yield* thumbnails(file);

          assert.deepStrictEqual(yield* detectVisual(file, 100_000), []);
          const found = yield* detectVisual(file, 100_000, { stingerHint: true });

          assert.deepStrictEqual(found, [
            {
              kind: "credits",
              startMs: 81_000,
              endMs: 89_500,
              source: "visual",
              confidence: 0.72,
              final: false,
            },
          ]);
        }),
      30_000,
    );

    it.effect(
      "confirms a final roll with no cache, and with a damaged manifest",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const file = yield* clip("final", [scene(77), roll(23)]);
          const segments = yield* detectVisual(file, 100_000);

          assert.deepStrictEqual(segments, [
            {
              kind: "credits",
              source: "visual",
              startMs: 77_000,
              endMs: 100_000,
              final: true,
              confidence: 0.92,
            },
          ]);

          yield* fs.writeFileString(yield* thumbnails(file), "{");

          assert.deepStrictEqual(yield* detectVisual(file, 100_000), segments);
        }),
      30_000,
    );

    it.effect(
      "keeps an isolated text card followed by a long scene out of the player",
      () =>
        Effect.gen(function* () {
          const file = yield* clip("screen", [scene(320), card(12), scene(68)]);
          const segments = yield* detectVisual(file, 400_000);

          assert.lengthOf(segments, 1);
          assert.isBelow(segments[0]?.confidence ?? 1, 0.55);
        }),
      30_000,
    );

    it.effect(
      "keeps a long epilogue card out of viewer skips while offering the following roll",
      () =>
        Effect.gen(function* () {
          const file = yield* clip("epilogue", [
            scene(96),
            [black(10), text("They never went home again.", "60")].join(","),
            scene(3),
            roll(19),
          ]);

          const segments = yield* detectVisual(file, 128_000);

          assert.lengthOf(segments, 2);
          assert.isBelow(segments[0]?.confidence ?? 1, 0.55);
          assert.isAtLeast(segments[1]?.confidence ?? 0, 0.85);
          assert.equal(segments[1]?.startMs, 109_000);
        }),
      30_000,
    );

    it.effect(
      "ignores darkness, bright lines and dialogue at the bottom of a dark frame",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;

          const file = yield* clip("dark", [
            scene(150),
            // Window lights and subtitles over a dim picture can form rows of bright strokes.
            [
              scene(15),
              "lutyuv=y=val*0.05+27",
              text("In the house", "48"),
              text("I saw you", "76"),
            ].join(","),
            [black(15), "drawgrid=w=16:h=24:t=1:c=white"].join(","),
            [scene(20), "lutyuv=y=val*0.07+14", text("We will meet again.", "121")].join(","),
          ]);

          assert.deepStrictEqual(yield* detectVisual(file, 200_000), []);

          // The cached frames suffice to rule out credits even if the video goes offline.
          yield* thumbnails(file);
          yield* fs.remove(file.path);

          assert.deepStrictEqual(yield* detectVisual(file, 200_000), []);
        }),
      30_000,
    );

    it.effect(
      "reuses cached thumbnails when the final partial slot has no frame",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const file = yield* clip("offbyone", [scene(150), scene(50)]);
          const manifestPath = yield* thumbnails(file);

          const manifest = yield* Schema.decodeEffect(Schema.fromJsonString(TrickplayManifest))(
            yield* fs.readFileString(manifestPath),
          );

          // A video stream ending before the container's final partial interval writes one fewer
          // thumbnail than Math.ceil(durationMs / intervalMs).
          yield* fs.writeFileString(
            manifestPath,
            JSON.stringify({ ...manifest, thumbnailCount: manifest.thumbnailCount - 1 }),
          );
          yield* fs.remove(file.path);

          assert.deepStrictEqual(yield* detectVisual(file, 200_000), []);
        }),
      30_000,
    );

    it.effect(
      "checks the source behind tone-mapped HDR thumbnails",
      () =>
        Effect.gen(function* () {
          const pq = "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc";
          const file = yield* clip("pq", [`${scene(63)},${pq}`, `${card(17)},${pq}`]);

          assert.strictEqual(file.probe.video?.dynamicRange, "hdr10");
          yield* thumbnails(file);

          assert.deepStrictEqual(yield* detectVisual(file, 80_000), [
            {
              kind: "credits",
              source: "visual",
              startMs: 63_000,
              endMs: 80_000,
              final: true,
              confidence: 0.72,
            },
          ]);
        }),
      30_000,
    );
  });
});
