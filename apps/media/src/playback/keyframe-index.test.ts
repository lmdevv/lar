import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Duration, Effect, FileSystem, Layer, Option, Path } from "effect";

import * as DiskCache from "../disk-cache.ts";
import { MediaFileId } from "@lar-media/contracts/ids";
import { probeFile } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as KeyframeIndex from "./keyframe-index.ts";

const hasFfmpeg = await ffmpegAvailable();

const indexLayer = Layer.unwrap(
  Effect.gen(function* () {
    const workspace = yield* FixtureWorkspace.Service;
    const path = yield* Path.Path;
    const config = testConfigLayer({ DATA_DIR: path.join(workspace.root, "data") });

    return KeyframeIndex.layer.pipe(
      Layer.provideMerge(DiskCache.layer),
      Layer.provideMerge(MediaTools.layer),
      Layer.provide(config),
    );
  }),
).pipe(Layer.provideMerge(FixtureWorkspace.layer), Layer.provideMerge(NodeServices.layer));

/** The files whose walks `heldChunks` holds, beside `late.mkv`; a test releases its own. */
const heldWalks = new Set<string>();

/**
 * The file system with every 8 KiB read past the start of `late.mkv` or a file in `heldWalks`, the
 * walk of a Matroska file's first group past the bytes the index read, held for a minute, as on a
 * share that stopped answering; the index's reads answer at once. `late.mkv` opens after 1.6 s,
 * which leaves its Cues just inside the negotiation's two-second wait.
 */
const heldChunks = Layer.effect(
  FileSystem.FileSystem,
  Effect.map(FileSystem.FileSystem, (fs) =>
    FileSystem.FileSystem.of({
      ...fs,
      open: (path, options) =>
        Effect.map(
          path.endsWith("late.mkv")
            ? Effect.sleep("1600 millis").pipe(Effect.andThen(fs.open(path, options)))
            : fs.open(path, options),
          (file) => ({
            ...file,
            readAlloc: (size, readOptions) =>
              size === 8 * 1024 &&
              (readOptions?.position ?? 0n) > 0n &&
              (path.endsWith("late.mkv") || heldWalks.has(path))
                ? Effect.sleep("60 seconds").pipe(Effect.andThen(file.readAlloc(size, readOptions)))
                : file.readAlloc(size, readOptions),
          }),
        ),
    }),
  ),
);

/** The index over the file system `heldChunks` stalls. */
const heldIndexLayer = Layer.unwrap(
  Effect.gen(function* () {
    const workspace = yield* FixtureWorkspace.Service;
    const path = yield* Path.Path;
    const config = testConfigLayer({ DATA_DIR: path.join(workspace.root, "data") });

    return KeyframeIndex.layer.pipe(
      Layer.provideMerge(DiskCache.layer),
      Layer.provideMerge(MediaTools.layer),
      Layer.provide(config),
      Layer.provide(heldChunks),
    );
  }),
).pipe(Layer.provideMerge(FixtureWorkspace.layer), Layer.provideMerge(NodeServices.layer));

const resolved = Effect.fn(function* (file: string, fileId: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file);
  const probe = yield* probeFile(file);

  return {
    fileId: MediaFileId.make(fileId),
    path: file,
    sizeBytes: Number(info.size),
    modifiedAtMs: 1,
    probe,
    subtitles: [],
  };
});

describe.skipIf(!hasFfmpeg)("KeyframeIndex", () => {
  layer(indexLayer, { excludeTestServices: true, timeout: "60 seconds" })((it) => {
    it.effect("reads Matroska Cues, scans other containers, and caches both", () =>
      Effect.gen(function* () {
        const { library } = yield* FixtureWorkspace.Service;
        const path = yield* Path.Path;
        const index = yield* KeyframeIndex.Service;
        const tools = yield* MediaTools.Service;
        const mkv = yield* resolved(path.join(library.moviesRoot, library.remuxMovie), "remux");
        const mp4 = yield* resolved(path.join(library.moviesRoot, library.directMovie), "direct");

        const fromCues = (yield* index.keyframes(mkv)).times;
        const fromScan = (yield* index.keyframes(mp4)).times;

        const ffprobeKeyframes = (yield* tools.ffprobe([
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "packet=pts_time,flags",
          "-of",
          "csv=p=0",
          mkv.path,
        ]))
          .split("\n")
          .filter((line) => line.includes(",K"))
          .map((line) => Number(line.split(",")[0]));

        assert.deepStrictEqual(fromCues, [0, 2, 4, 6, 8, 10]);
        assert.deepStrictEqual(fromCues, ffprobeKeyframes);
        assert.deepStrictEqual(fromScan.slice(0, 3), [0, 2, 4]);

        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(mp4.path);

        assert.deepStrictEqual(yield* index.keyframes(mp4), {
          times: fromScan,
          hidesPictures: false,
        });
      }),
    );

    it.effect(
      "says a video-only Matroska trim hides its open GOP's leading pictures, which carry no time, and one with sound does not",
      () =>
        Effect.gen(function* () {
          const { root } = yield* FixtureWorkspace.Service;
          const tools = yield* MediaTools.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const index = yield* KeyframeIndex.Service;
          const folder = path.join(root, "matroska-trims");
          const source = path.join(folder, "source.mp4");
          const quiet = ["-hide_banner", "-nostdin", "-v", "error", "-y"];

          yield* fs.makeDirectory(folder, { recursive: true });
          // libx265's open GOPs: each keyframe's leading pictures follow it but are shown before it.
          yield* tools.ffmpeg([
            ...quiet,
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x240:rate=24:duration=6",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=6",
            "-c:v",
            "libx265",
            "-preset",
            "ultrafast",
            "-c:a",
            "aac",
            "-x265-params",
            "log-level=error:keyint=48:min-keyint=48:scenecut=0:open-gop=1",
            source,
          ]);

          const hides: Record<string, boolean> = {};

          for (const [name, maps] of [
            ["video only", ["-map", "0:v"]],
            ["with sound", []],
          ] as const) {
            const trim = path.join(folder, `${name}.mkv`);

            yield* tools.ffmpeg([
              ...quiet,
              "-ss",
              "2.52",
              "-i",
              source,
              ...maps,
              "-c",
              "copy",
              trim,
            ]);
            hides[name] = (yield* index.keyframes(yield* resolved(trim, name))).hidesPictures;
          }

          assert.deepStrictEqual(hides, { "video only": true, "with sound": false });
        }),
      60_000,
    );
  });

  layer(heldIndexLayer, { excludeTestServices: true, timeout: "60 seconds" })((it) => {
    /**
     * A video-only trim of an open-GOP film, named `name` in `folder`: a finished walk of its
     * first group says it hides its leading pictures. Its keyframe is coded losslessly, so the
     * walk reads past the bytes the index read. Both trims are cut from one encode of the film.
     */
    const videoOnlyTrim = Effect.fn(function* (folder: string, name: string) {
      const { root } = yield* FixtureWorkspace.Service;
      const tools = yield* MediaTools.Service;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const film = path.join(root, "open-gop-film");
      const source = path.join(film, "source.mp4");
      const trim = path.join(folder, name);
      const quiet = ["-hide_banner", "-nostdin", "-v", "error"];

      yield* fs.makeDirectory(folder, { recursive: true });

      if (!(yield* fs.exists(source))) {
        yield* fs.makeDirectory(film, { recursive: true });
        yield* tools.ffmpeg([
          ...quiet,
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=1280x720:rate=24:duration=4",
          "-c:v",
          "libx265",
          "-preset",
          "ultrafast",
          "-x265-params",
          "log-level=error:keyint=48:min-keyint=48:scenecut=0:open-gop=1:lossless=1",
          source,
        ]);
      }

      yield* tools.ffmpeg([...quiet, "-ss", "2.52", "-i", source, "-c", "copy", trim]);

      return trim;
    });

    it.effect(
      "says nothing is hidden when the walk of a Matroska file's first group does not finish in time, and walks it again at the next play",
      () =>
        Effect.gen(function* () {
          const { root } = yield* FixtureWorkspace.Service;
          const path = yield* Path.Path;
          const index = yield* KeyframeIndex.Service;
          const trim = yield* videoOnlyTrim(path.join(root, "held-walk"), "video only.mkv");
          const file = yield* resolved(trim, "held");

          heldWalks.add(trim);
          const held = (yield* index.keyframes(file)).hidesPictures;

          heldWalks.delete(trim);
          const released = (yield* index.keyframes(file)).hidesPictures;

          // Held, the walk says nothing and is not cached; released, it finds the leading pictures.
          assert.deepStrictEqual({ held, released }, { held: false, released: true });
        }),
      60_000,
    );

    it.effect(
      "answers inside the negotiation's two-second wait when a Matroska file's Cues come in time, however long the walk of its first group would take",
      () =>
        Effect.gen(function* () {
          const { root } = yield* FixtureWorkspace.Service;
          const path = yield* Path.Path;
          const index = yield* KeyframeIndex.Service;
          const trim = yield* videoOnlyTrim(path.join(root, "late-walk"), "late.mkv");

          const found = yield* index.keyframesWithin(
            yield* resolved(trim, "late"),
            Duration.seconds(2),
          );

          assert.deepStrictEqual(
            Option.map(found, (keyframes) => keyframes.hidesPictures),
            Option.some(false),
          );
        }),
      60_000,
    );
  });
});
