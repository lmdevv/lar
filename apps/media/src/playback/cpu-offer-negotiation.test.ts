import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, ManagedRuntime, Path, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { afterAll } from "vitest";

import { LibraryId } from "@media/contracts/ids";
import { type ClientCapabilities, NegotiateResponse } from "@media/contracts/media-playback";

import * as LibraryScanner from "../library/library-scanner.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { signTestToken } from "../testing/test-tokens.ts";
import { keyOf, StoredFigures } from "./cpu-capacity.ts";
import * as CpuMeasurement from "./cpu-measurement.ts";

const hasFfmpeg = await ffmpegAvailable();

const LIBRARY = LibraryId.make("cpu-offers");

const FILM = "Wide Film (2024)/Wide Film (2024).mp4";

/**
 * A data folder holding what this machine's CPU sustains, as a small one would: four CPUs that keep
 * up with H.264 to 1080 lines, HEVC to 720, and AV1 nowhere at 24 fps. It is saved under the key the
 * service reads for this CPU and its ffmpeg (the version line, as `knowBuild` reads it), so the
 * service, which measures nothing in a test, plans with it.
 */
const seeded = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tools = yield* MediaTools.Service;
  const folder = yield* fs.makeTempDirectory({ prefix: "media-cpu-offers-" });
  const listing = yield* tools.ffmpeg(["-hide_banner", "-version"]);

  const version = (
    listing
      .trim()
      .split("\n")
      .find((line) => !line.startsWith("libva info:")) ?? ""
  ).slice(0, 200);

  const cpu = yield* CpuMeasurement.identify();

  const saved = yield* Schema.encodeEffect(StoredFigures)({
    key: keyOf(cpu, version),
    cpus: 4,
    quiet: true,
    rows: {
      "encode.cpu.h264": { perFrame1080: 0.05, perFrame480: 0.012, parallelism: 4 },
      "encode.cpu.hevc": { perFrame1080: 0.12, perFrame480: 0.03, parallelism: 4 },
      "encode.cpu.av1": { perFrame1080: 2, perFrame480: 0.5, parallelism: 3 },
    },
  });

  yield* fs.writeFileString(path.join(folder, "cpu-capacity.json"), saved);

  return folder;
});

/** The real tools and file system, to seed the data folder before the server starts. */
const setup = ManagedRuntime.make(
  MediaTools.layer.pipe(
    Layer.provide(testConfigLayer({ FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg" })),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const dataDir = hasFfmpeg ? await setup.runPromise(seeded) : "";

afterAll(async () => {
  await setup.runPromise(
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.remove(dataDir, { recursive: true, force: true })),
      Effect.ignore,
    ),
  );
  await setup.dispose();
});

/** Writes the 1080-line H.264 film in the library, once, and scans it. */
const add = Effect.fn("CpuOffers.add")(function* () {
  const workspace = yield* FixtureWorkspace.Service;
  const tools = yield* MediaTools.Service;
  const scanner = yield* LibraryScanner.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(workspace.root, "cpu-offers");
  const file = path.join(root, FILM);

  if (!(yield* fs.exists(file))) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* tools.ffmpeg([
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=1920x1080:r=24:duration=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=4",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      file,
    ]);
  }

  yield* scanner.scan({ libraryId: LIBRARY, root, mode: "incremental" });

  return MemoryLibrary.fileIdOf(LIBRARY, FILM);
}, Effect.orDie);

const client = (codec: string): ClientCapabilities => ({
  containers: [],
  videoCodecs: [codec === "h264" ? { codec } : { codec, profiles: ["Main"] }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: false,
  mse: true,
});

/** A negotiation for a client of `codec` alone: its status and body, and the stream stopped. */
const negotiate = Effect.fn("CpuOffers.negotiate")(function* (codec: string) {
  const server = yield* MediaTestServer.Service;
  const token = signTestToken({ fid: yield* add(), sid: `cpu-offers-${codec}` });

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ token, capabilities: client(codec) }),
    ),
  );

  const body: unknown = yield* response.json;

  if (response.status === 200) {
    const answer = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(NegotiateResponse))(body);

    yield* HttpClient.execute(
      HttpClientRequest.post(`${server.baseUrl}/api/playback/stop`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ token, streamId: answer.streamId }),
      ),
    );

    return { status: response.status, answer, body };
  }

  return { status: response.status, answer: undefined, body };
}, Effect.orDie);

/** Waits until the capability service read the saved figures. */
const figuresKnown = Effect.gen(function* () {
  const server = yield* MediaTestServer.Service;

  yield* Effect.sync(() =>
    server.logged().some((entry) => entry.message === "TranscodeCapabilities.cpu_known"),
  ).pipe(
    Effect.filterOrFail((known) => known),
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 300 }),
    Effect.orDie,
  );
});

describe.skipIf(!hasFfmpeg)("what a client is offered on a CPU of measured speed", () => {
  layer(MediaTestServer.layer({ DATA_DIR: dataDir, HARDWARE_ACCELERATION: "none" }), {
    excludeTestServices: true,
    timeout: "120 seconds",
  })((it) => {
    it.effect(
      "plays HEVC at the tallest height one software encode keeps up at, and says the CPU's speed held it there",
      () =>
        Effect.gen(function* () {
          yield* figuresKnown;
          const { status, answer, body } = yield* negotiate("hevc");

          assert.strictEqual(status, 200, JSON.stringify(body));
          assert.deepInclude(answer?.video, { codec: "hevc", width: 1280, height: 720 });
          assert.deepStrictEqual(answer?.transcode?.limited, { reason: "cpu-speed", height: 720 });
        }),
      60_000,
    );

    it.effect(
      "plays H.264 at the film's own height where the CPU keeps up with it, held by nothing",
      () =>
        Effect.gen(function* () {
          yield* figuresKnown;
          const { status, answer, body } = yield* negotiate("h264");

          assert.strictEqual(status, 200, JSON.stringify(body));
          assert.deepInclude(answer?.video, { codec: "h264", width: 1920, height: 1080 });
          assert.isUndefined(answer?.transcode?.limited);
        }),
      60_000,
    );

    it.effect(
      "refuses a client of AV1 alone, which the CPU keeps up with at no height, as it refuses a codec it cannot encode",
      () =>
        Effect.gen(function* () {
          yield* figuresKnown;
          const { status, body } = yield* negotiate("av1");

          assert.strictEqual(status, 422, JSON.stringify(body));
          assert.deepInclude(body, { _tag: "UnsupportedPlayback", reason: "no-transcode-target" });
        }),
      60_000,
    );
  });
});
