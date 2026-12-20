import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { MediaFileId } from "@lar-media/contracts/ids";
import type { SegmentInput } from "@lar-media/contracts/server-functions";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import { Effect, FileSystem, Layer, Path } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import { modifiedAtMs } from "../platform/file-info.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as TrickplayStore from "../trickplay/trickplay-store.ts";
import { analyzeSegments } from "./analysis.ts";
import { loadFingerprints, pruneFingerprints, storeFingerprints } from "./cache.ts";

const services = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const config = testConfigLayer({
      DATA_DIR: yield* fs.makeTempDirectoryScoped().pipe(Effect.orDie),
      FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
    });

    return Layer.mergeAll(MediaTools.layer, TrickplayStore.layer).pipe(Layer.provideMerge(config));
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const episode = (id: string): SegmentInput => ({
  fileId: MediaFileId.make(id),
  modifiedAtMs: EpochMillis.make(1000),
  sizeBytes: Bytes.make(4000),
  revision: id,
  durationMs: 600_000,
  episode: true,
  segments: [],
  seed: false,
});

const source = (file: SegmentInput) =>
  ({
    fileId: file.fileId,
    sizeBytes: file.sizeBytes,
    modifiedAtMs: file.modifiedAtMs,
    path: "/dev/null",
    subtitles: [],
    probe: {
      formatName: "matroska",
      container: "mkv",
      startSeconds: 0,
      durationSeconds: file.durationMs / 1000,
      audio: [{ codec: "aac", channels: 2, index: 1, default: true }],
      subtitles: [],
      chapters: [],
    },
  }) satisfies CheckedMediaFile;

const samples = {
  intro: {
    startMs: 0,
    silence: [],
    values: Array.from({ length: 80 }, (_, i) => Math.imul(i, 0x9e3779b1) >>> 0),
  },
  credits: { startMs: 510_000, values: [], silence: [] },
};

layer(services)((it) => {
  it.effect("uses a manual seed only with permission and an exact match to the cached cut", () =>
    Effect.gen(function* () {
      const target = episode("two");

      const peer: SegmentInput = {
        ...episode("one"),
        segments: [{ kind: "intro", source: "manual", startMs: 0, endMs: 11_000, confidence: 1 }],
      };

      const seeded = { ...peer, seed: true, revision: "edited" };

      yield* storeFingerprints(target, samples);
      yield* storeFingerprints(peer, samples);

      const run = (input: SegmentInput) => analyzeSegments(source(target), target, [input]);

      assert.deepEqual((yield* run(peer)).get(target.fileId), []);
      assert.deepEqual((yield* run(seeded)).get(target.fileId), [
        { kind: "intro", source: "audio", startMs: 0, endMs: 11_000, confidence: 0.9 },
      ]);
      assert.deepEqual(
        (yield* run({ ...seeded, modifiedAtMs: EpochMillis.make(2000) })).get(target.fileId),
        [],
      );
      assert.deepEqual(
        (yield* run({ ...seeded, sizeBytes: Bytes.make(23) })).get(target.fileId),
        [],
      );

      const fromEditor = yield* analyzeSegments(source(seeded), seeded, [target]);

      assert.equal(fromEditor.get(target.fileId)?.[0]?.source, "audio");
    }),
  );

  it.effect("a damaged cached window is ignored and can be replaced", () =>
    Effect.gen(function* () {
      const file = episode("first");
      const config = yield* MediaConfig.Service;
      const path = yield* Path.Path;

      yield* storeFingerprints(file, samples);

      yield* Effect.sync(() => {
        using db = new DatabaseSync(path.join(config.dataDir, "segments", "fingerprints.sqlite"));

        db.exec("UPDATE fingerprints SET samples = '{corrupt' WHERE fileId = 'first'");
      });

      assert.equal((yield* loadFingerprints([file])).size, 0);

      yield* storeFingerprints(file, samples);
      assert.deepEqual((yield* loadFingerprints([file])).get(file.fileId), samples);
    }),
  );

  it.effect("sweeps removed cuts in bounded pages and keeps a replacement written mid-sweep", () =>
    Effect.gen(function* () {
      const files = Array.from({ length: 102 }, (_, i) => episode(String(i)));
      const replacement = { ...episode("0"), sizeBytes: Bytes.make(1234) };

      yield* Effect.forEach(files, (file) => storeFingerprints(file, samples));

      yield* pruneFingerprints(
        Effect.fnUntraced(function* (entries) {
          assert.isAtMost(entries.length, 100);

          if (entries.some((entry) => entry.fileId === "0"))
            yield* storeFingerprints(replacement, samples);

          return ["1"];
        }),
      );

      assert.deepEqual([...(yield* loadFingerprints(files)).keys()], ["1"]);
      assert.deepEqual((yield* loadFingerprints([replacement])).get("0"), samples);
    }),
  );
});

describe.skipIf(!(await ffmpegAvailable()))("FFmpeg", () => {
  layer(services, { excludeTestServices: true })((it) => {
    it.effect(
      "caches extracted windows only for the cut the scanner observed",
      () =>
        Effect.gen(function* () {
          const tools = yield* MediaTools.Service;
          const muxers = yield* tools.ffmpeg(["-muxers"]);

          if (!muxers.includes("chromaprint")) return;

          const fs = yield* FileSystem.FileSystem;
          const config = yield* MediaConfig.Service;
          const path = yield* Path.Path;
          const clip = path.join(config.dataDir, "episode.flac");
          const stale = { ...episode("clip"), durationMs: 100_000 };

          yield* tools.ffmpeg([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=f=440:d=100:r=11025",
            clip,
          ]);

          const file = { ...source(stale), path: clip };
          const error = yield* Effect.flip(analyzeSegments(file, stale, []));

          assert.isTrue(error.retry);
          assert.equal((yield* loadFingerprints([stale])).size, 0);

          const info = yield* fs.stat(clip);

          const target = {
            ...stale,
            modifiedAtMs: EpochMillis.make(modifiedAtMs(info)),
            sizeBytes: Bytes.make(Number(info.size)),
          };

          yield* analyzeSegments({ ...source(target), path: clip }, target, []);

          const windows = (yield* loadFingerprints([target])).get(target.fileId);

          assert.isAbove(windows?.intro?.values.length ?? 0, 0);
          assert.isAbove(windows?.credits?.values.length ?? 0, 0);
          assert.equal(windows?.credits?.startMs, 85_000);
        }),
      30_000,
    );

    it.effect(
      "a subtitle protects the scene through failed audio and video reads and a rerun",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const config = yield* MediaConfig.Service;
          const readPath = path.join(config.dataDir, "show.srt");

          const target: SegmentInput = {
            ...episode("show"),
            segments: [
              {
                kind: "credits",
                source: "visual",
                startMs: 450_000,
                endMs: 475_000,
                confidence: 0.72,
                final: false,
              },
              {
                kind: "credits",
                source: "chapter",
                startMs: 480_000,
                endMs: 600_000,
                confidence: 0.95,
                final: true,
              },
            ],
          };

          const file = source(target);

          yield* fs.writeFileString(readPath, "1\n00:09:30,000 --> 00:09:32,000\nYou came back!\n");

          const checked: CheckedMediaFile = {
            ...file,
            subtitles: [
              {
                path: readPath,
                readPath,
                format: "srt",
                default: true,
                forced: false,
                hearingImpaired: false,
              },
            ],
            probe: {
              ...file.probe,
              video: {
                index: 0,
                codec: "h264",
                width: 640,
                height: 360,
                bitDepth: 8,
                dynamicRange: "sdr",
              },
            },
          };

          const result = yield* analyzeSegments(checked, target, []);
          const segments = result.get(target.fileId) ?? [];

          assert.deepEqual(segments, [
            {
              kind: "credits",
              source: "subtitle",
              startMs: 480_000,
              endMs: 568_000,
              confidence: 0.8,
              final: false,
            },
          ]);
          assert.deepEqual(
            (yield* analyzeSegments(checked, { ...target, segments }, [])).get(target.fileId),
            segments,
          );
        }),
      30_000,
    );

    it.effect("reads legacy v1 JSON rows and handles concurrent v2 cache writes under WAL", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const config = yield* MediaConfig.Service;
        const legacy = episode("legacy-v1");

        // Ensure the table exists, then insert a v1 JSON row directly.
        yield* storeFingerprints(episode("init-v2"), samples);

        const dbPath = path.join(config.dataDir, "segments", "fingerprints.sqlite");
        using db = new DatabaseSync(dbPath);

        db.prepare(
          `INSERT OR REPLACE INTO fingerprints
          (fileId, sizeBytes, modifiedAtMs, durationMs, version, samples) VALUES (?, ?, ?, ?, 1, ?)`,
        ).run(
          legacy.fileId,
          legacy.sizeBytes,
          legacy.modifiedAtMs,
          legacy.durationMs,
          JSON.stringify(samples),
        );

        const peers = Array.from({ length: 6 }, (_, i) => episode(`concurrent-${String(i)}`));

        yield* Effect.forEach(peers, (peer) => storeFingerprints(peer, samples), {
          concurrency: 6,
        });

        const loaded = yield* loadFingerprints([legacy, ...peers]);

        assert.deepEqual(loaded.get(legacy.fileId), samples);

        for (const peer of peers) {
          assert.deepEqual(loaded.get(peer.fileId), samples);
        }
      }),
    );
  });
});
