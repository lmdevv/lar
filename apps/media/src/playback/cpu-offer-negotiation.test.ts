import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import {
  Duration,
  Effect,
  FileSystem,
  Layer,
  ManagedRuntime,
  Path,
  Schedule,
  Schema,
} from "effect";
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

/** The ffmpeg version line, as `knowBuild` reads it, which figures are keyed by. */
const versionLine = Effect.gen(function* () {
  const tools = yield* MediaTools.Service;
  const listing = yield* tools.ffmpeg(["-hide_banner", "-version"]);

  return (
    listing
      .trim()
      .split("\n")
      .find((line) => !line.startsWith("libva info:")) ?? ""
  ).slice(0, 200);
});

/**
 * A data folder holding what a small CPU sustains: four CPUs on which one encode runs at 1.25 times
 * 24 fps up to 1080 lines in H.264, to 720 in HEVC, and nowhere in AV1. Saved under the key the
 * service reads for this CPU and its ffmpeg, or under another build's when `elsewhere`, which the
 * service must not read.
 */
const seeded = (elsewhere: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = yield* fs.makeTempDirectory({ prefix: "media-cpu-offers-" });
    const version = yield* versionLine;
    const cpu = yield* CpuMeasurement.identify();

    const saved = yield* Schema.encodeEffect(StoredFigures)({
      key: keyOf(CpuMeasurement.recipe, cpu, elsewhere ? `${version} (another build)` : version),
      cpus: 4,
      rows: {
        "encode.cpu.h264": { perFrame1080: 0.05, perFrame480: 0.012 },
        "encode.cpu.hevc": { perFrame1080: 0.14, perFrame480: 0.04 },
        "encode.cpu.av1": { perFrame1080: 2, perFrame480: 0.5 },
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

const dataDir = hasFfmpeg ? await setup.runPromise(seeded(false)) : "";

const staleDir = hasFfmpeg ? await setup.runPromise(seeded(true)) : "";

/** An empty data folder, for a server that measures. */
const freshDir = hasFfmpeg
  ? await setup.runPromise(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectory({ prefix: "media-cpu-measured-" })),
      ),
    )
  : "";

afterAll(async () => {
  await setup.runPromise(
    Effect.forEach([dataDir, staleDir, freshDir], (folder) =>
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.remove(folder, { recursive: true, force: true })),
        Effect.ignore,
      ),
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

/** Waits until the server logged `message` (within 30 s, or `times` tenths of a second). */
const logged = (message: string, times = 300) =>
  Effect.gen(function* () {
    const server = yield* MediaTestServer.Service;

    yield* Effect.sync(() => server.logged().some((entry) => entry.message === message)).pipe(
      Effect.filterOrFail((known) => known),
      Effect.retry({ schedule: Schedule.spaced("100 millis"), times }),
      Effect.orDie,
    );
  });

/** Waits until the capability service read the saved figures. */
const figuresKnown = logged("TranscodeCapabilities.cpu_known");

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

describe.skipIf(!hasFfmpeg)("figures saved for another CPU, build, or measurement", () => {
  layer(MediaTestServer.layer({ DATA_DIR: staleDir, HARDWARE_ACCELERATION: "none" }), {
    excludeTestServices: true,
    timeout: "120 seconds",
  })((it) => {
    it.effect(
      "are never read: HEVC plays at the film's own height, held by nothing",
      () =>
        Effect.gen(function* () {
          yield* logged("TranscodeCapabilities.cpu_figures_unread");
          const { status, answer, body } = yield* negotiate("hevc");

          assert.strictEqual(status, 200, JSON.stringify(body));
          assert.deepInclude(answer?.video, { codec: "hevc", width: 1920, height: 1080 });
          assert.isUndefined(answer?.transcode?.limited);
        }),
      60_000,
    );
  });
});

/**
 * The machine's CPU time as the kernel would count it while `busyShare` of the machine is kept busy
 * by others, until `loadedSamples` reads have been made, then while nothing else runs.
 */
const machine = (loadedSamples: number, busyShare: number) => {
  let reads = 0;
  let busy = 0;
  let total = 0;

  return () => {
    reads += 1;
    total += 1_000_000;
    busy += reads <= loadedSamples ? busyShare * 1_000_000 : 0;

    return { busy, total };
  };
};

describe.skipIf(!hasFfmpeg)("a server measuring its CPU beside other processes", () => {
  // One row's measurement reads the machine's time twice in each of six runs.
  layer(
    MediaTestServer.layer(
      { DATA_DIR: freshDir, HARDWARE_ACCELERATION: "none" },
      {
        cpuMeasurement: {
          rows: ["encode.cpu.h264"],
          times: machine(12, 0.375),
          againAfter: Duration.millis(200),
        },
      },
    ),
    { excludeTestServices: true, timeout: "660 seconds" },
  )((it) => {
    it.effect(
      "drops what it measured while others kept the machine busy, and keeps what it measures once they leave it idle",
      () =>
        Effect.gen(function* () {
          const server = yield* MediaTestServer.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          // Two measurements at the lowest priority: minutes on a machine busy with other work.
          yield* logged("TranscodeCapabilities.cpu_known", 6000);

          const messages = server.logged().map((entry) => entry.message);
          const dropped = messages.indexOf("TranscodeCapabilities.cpu_measurement_dropped");

          assert.isAtLeast(dropped, 0, "the busy measurement was dropped");
          assert.isBelow(dropped, messages.indexOf("TranscodeCapabilities.cpu_known"));

          const saved = yield* fs
            .readFileString(path.join(freshDir, "cpu-capacity.json"))
            .pipe(Effect.flatMap(Schema.decodeEffect(StoredFigures)));

          const cpu = yield* CpuMeasurement.identify();

          assert.strictEqual(saved.key, keyOf(CpuMeasurement.recipe, cpu, yield* versionLine));
          assert.deepStrictEqual(Object.keys(saved.rows), ["encode.cpu.h264"]);
        }),
      660_000,
    );
  });
});
