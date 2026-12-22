import { assert, describe, layer } from "@effect/vitest";
import { Duration, Effect, Fiber, FileSystem, Path, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { LibraryId } from "@lar-media/contracts/ids";
import {
  type ClientCapabilities,
  type ConnectionReport,
  NegotiateResponse,
  type PlaybackQuality,
} from "@lar-media/contracts/media-playback";

import * as LibraryScanner from "../library/library-scanner.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { signTestToken } from "../testing/test-tokens.ts";

const hasFfmpeg = await ffmpegAvailable();

/** A browser that plays H.264 and AAC over MSE but not Matroska, so a Matroska file remuxes. */
const browser: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264" }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

const FILM = "Fast Film (2024)/Fast Film (2024).mkv";

/** The first run folder of any stream, whose listings the gate below holds while armed. */
const FIRST_RUN_FOLDER = /[/\\]transcode[/\\][^/\\]+[/\\]1$/u;

/** Holds every listing of a stream's first run folder while armed, so its segments never look ready. */
const gate = { armed: false, opened: Promise.withResolvers<void>() };

const openGate = Effect.sync(() => {
  gate.armed = false;
  gate.opened.resolve();
});

const heldListings = (real: FileSystem.FileSystem): FileSystem.FileSystem =>
  FileSystem.FileSystem.of({
    ...real,
    readDirectory: (directory, options) =>
      gate.armed && FIRST_RUN_FOLDER.test(directory)
        ? Effect.promise(() => gate.opened.promise).pipe(
            Effect.andThen(real.readDirectory(directory, options)),
          )
        : real.readDirectory(directory, options),
  });

const decodeNegotiation = Schema.decodeUnknownEffect(Schema.toCodecJson(NegotiateResponse));

const decodeBitRate = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ format: Schema.Struct({ bit_rate: Schema.FiniteFromString }) }),
  ),
);

const local = (baseUrl: string, url: string): string => {
  const parsed = new URL(url);

  return `${baseUrl}${parsed.pathname}${parsed.search}`;
};

/** Negotiates `fileId` in playback session `sid`, on Auto when `connection` is given. */
const negotiated = Effect.fn(function* (
  fileId: string,
  sid: string,
  connection: ConnectionReport | undefined,
  quality?: PlaybackQuality,
) {
  const server = yield* MediaTestServer.Service;

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
      // JSON leaves out a field that is undefined, as a client that does not send it.
      HttpClientRequest.bodyJsonUnsafe({
        token: signTestToken({ fid: fileId, sid }),
        capabilities: browser,
        connection,
        quality,
      }),
    ),
  ).pipe(Effect.orDie);

  const body = yield* response.json.pipe(Effect.orDie);

  assert.strictEqual(response.status, 200, JSON.stringify(body));

  return yield* decodeNegotiation(body).pipe(Effect.orDie);
});

/**
 * Stops `streamId`, a stream of `fileId` in playback session `sid`, ending its encoder, which would
 * otherwise run on beside the next test.
 */
const stopped = Effect.fn(function* (fileId: string, sid: string, streamId: string | undefined) {
  const server = yield* MediaTestServer.Service;

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${server.baseUrl}/api/playback/stop`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ token: signTestToken({ fid: fileId, sid }), streamId }),
    ),
  ).pipe(Effect.orDie);

  assert.strictEqual(response.status, 204);
});

/** Fetches `names` of a stream in order, each whole before the next is asked for. */
const fetchInOrder = Effect.fn(function* (playlistUrl: string, names: ReadonlyArray<string>) {
  const server = yield* MediaTestServer.Service;
  const playlist = new URL(local(server.baseUrl, playlistUrl));

  for (const name of names) {
    const response = yield* HttpClient.get(
      new URL(`${name}${playlist.search}`, playlist).toString(),
    );

    assert.strictEqual(response.status, 200, name);
    yield* response.arrayBuffer;
  }
}, Effect.orDie);

/**
 * Waits until the encoder of `streamId` wrote fragment `index` of its first run. The film has a
 * keyframe every two seconds, so each fragment of a copy is one segment.
 */
const fragmentWritten = Effect.fn(function* (streamId: string | undefined, index: number) {
  const server = yield* MediaTestServer.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fragment = path.join(server.transcodeDir, streamId ?? "", "1", `f${index}.m4s`);

  yield* fs
    .exists(fragment)
    .pipe(Effect.repeat({ until: (present) => present, schedule: Schedule.spaced("10 millis") }));
}, Effect.orDie);

/** The film `addFilm` wrote, once per bitrate; the tests only read it. */
const films = new Map<number, { readonly fileId: string; readonly bitRate: number }>();

/**
 * Writes a 12-second Matroska film of H.264 at 640x360 and about `megabits` Mb/s with AAC into a library of its own, scans it, and returns its file ID and the average bitrate its
 * probe reads.
 */
const writeFilm = Effect.fn(function* (megabits: number) {
  const workspace = yield* FixtureWorkspace.Service;
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const library = LibraryId.make(`film-${megabits}m`);
  const root = path.join(workspace.root, `film-${megabits}m`);
  const file = path.join(root, FILM);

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
    "testsrc2=size=640x360:rate=24:duration=12",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=12",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "48",
    "-b:v",
    `${megabits}M`,
    "-minrate",
    `${megabits}M`,
    "-maxrate",
    `${megabits}M`,
    "-bufsize",
    `${megabits / 2}M`,
    "-x264-params",
    "nal-hrd=cbr",
    "-c:a",
    "aac",
    file,
  ]);

  yield* (yield* LibraryScanner.Service)
    .scan({ libraryId: library, root, mode: "incremental" })
    .pipe(Effect.orDie);

  const probed = yield* tools.ffprobe(["-v", "error", "-show_format", "-of", "json", file]);

  const film = {
    fileId: MemoryLibrary.fileIdOf(library, FILM),
    bitRate: (yield* decodeBitRate(probed)).format.bit_rate,
  };

  films.set(megabits, film);

  return film;
}, Effect.orDie);

const addFilm = (megabits: number) =>
  Effect.suspend(() => {
    const written = films.get(megabits);

    return written === undefined ? writeFilm(megabits) : Effect.succeed(written);
  });

describe.skipIf(!hasFfmpeg)("Auto quality over HTTP", () => {
  layer(MediaTestServer.layer({}, { fileSystem: heldListings }), {
    excludeTestServices: true,
    timeout: "120 seconds",
  })((it) => {
    it.effect(
      "answers a stall on Auto with a lower stream, lower again on a second, and Original as before",
      () =>
        Effect.gen(function* () {
          const { fileId, bitRate } = yield* addFilm(6);
          const first = yield* negotiated(fileId, "auto", { stalled: false });

          assert.strictEqual(first.mode, "remux");
          assert.deepStrictEqual(first.connection, {
            limit: undefined,
            estimate: undefined,
            maxBitrate: undefined,
          });

          yield* fetchInOrder(first.url, ["init.mp4", "0.m4s", "1.m4s", "2.m4s"]);
          const lowered = yield* negotiated(fileId, "auto", { stalled: true });
          const limit = lowered.connection?.limit ?? 0;

          // The remux asked its average at the peak share; the ceiling keeps 0.6 of that, and the
          // link over loopback is far faster.
          assert.strictEqual(lowered.mode, "transcode-software");
          assert.approximately(limit, bitRate * 1.5 * 0.6, 2);
          assert.isAbove(lowered.connection?.estimate ?? 0, limit);
          assert.isAbove(lowered.connection?.maxBitrate ?? 0, 1_000_000);
          assert.isBelow(lowered.connection?.maxBitrate ?? Infinity, limit / 1.5);
          assert.strictEqual(lowered.video.height, 360);

          // A software encode of 360 lines is far ahead by the time the later segments are asked
          // for, so the latest request waits on nothing.
          yield* fetchInOrder(lowered.url, ["init.mp4", "0.m4s"]);
          yield* Effect.sleep(Duration.seconds(1));
          yield* fetchInOrder(lowered.url, ["1.m4s", "2.m4s"]);
          const lowest = yield* negotiated(fileId, "auto", { stalled: true });

          assert.strictEqual(lowest.mode, "transcode-software");
          assert.isBelow(lowest.connection?.limit ?? Infinity, limit);

          const original = yield* negotiated(fileId, "auto", undefined);

          assert.strictEqual(original.mode, "remux");
          assert.isUndefined(original.connection);

          const again = yield* negotiated(fileId, "auto", { stalled: false });

          assert.strictEqual(again.mode, "transcode-software");
          assert.strictEqual(again.connection?.limit, lowest.connection?.limit);
          yield* stopped(fileId, "auto", again.streamId);
        }),
      60_000,
    );

    it.effect(
      "keeps the viewer's own cap under what the connection allows",
      () =>
        Effect.gen(function* () {
          const { fileId } = yield* addFilm(6);

          const capped = yield* negotiated(
            fileId,
            "capped",
            { stalled: false },
            { maxHeight: 240 },
          );

          assert.strictEqual(capped.mode, "transcode-software");
          assert.strictEqual(capped.video.height, 240);

          yield* fetchInOrder(capped.url, ["init.mp4", "0.m4s"]);
          yield* Effect.sleep(Duration.seconds(1));
          yield* fetchInOrder(capped.url, ["1.m4s", "2.m4s"]);

          const stalled = yield* negotiated(
            fileId,
            "capped",
            { stalled: true },
            { maxHeight: 240 },
          );

          assert.isDefined(stalled.connection?.limit);
          assert.strictEqual(stalled.video.height, 240);
          yield* stopped(fileId, "capped", stalled.streamId);
        }),
      60_000,
    );

    it.effect(
      "knows no speed when the player fetched segments in parallel",
      () =>
        Effect.gen(function* () {
          const { fileId, bitRate } = yield* addFilm(6);

          gate.opened = Promise.withResolvers<void>();
          gate.armed = true;

          const first = yield* negotiated(fileId, "parallel", { stalled: false });

          assert.strictEqual(first.mode, "remux");

          // The remux writes the three segments first, so the requests wait only on the held
          // folder and never on the encoder, however busy the machine. Each request is asked for
          // while the one before it still waits there.
          yield* fragmentWritten(first.streamId, 2);

          const fetches = yield* Effect.forEach(["0.m4s", "1.m4s", "2.m4s"], (name) =>
            fetchInOrder(first.url, [name]).pipe(
              Effect.forkChild,
              Effect.tap(() => Effect.sleep(Duration.millis(50))),
            ),
          );

          yield* Effect.sleep(Duration.millis(200));
          yield* openGate;
          yield* Fiber.joinAll(fetches);

          const stalled = yield* negotiated(fileId, "parallel", { stalled: true });

          assert.strictEqual(stalled.mode, "transcode-software");
          assert.isUndefined(stalled.connection?.estimate);
          assert.approximately(stalled.connection?.limit ?? 0, bitRate * 1.5 * 0.6, 2);
          yield* stopped(fileId, "parallel", stalled.streamId);
        }).pipe(Effect.ensuring(openGate)),
      30_000,
    );

    it.effect(
      "changes nothing for a stall whose stream waited on the service",
      () =>
        Effect.gen(function* () {
          const { fileId } = yield* addFilm(6);

          gate.opened = Promise.withResolvers<void>();
          gate.armed = true;

          const first = yield* negotiated(fileId, "starved", { stalled: false });

          assert.strictEqual(first.mode, "remux");

          // Every listing of the stream's run folder waits on the gate, so its first segment's
          // request waits on the service until the gate opens.
          const fetching = yield* fetchInOrder(first.url, ["0.m4s"]).pipe(Effect.forkChild);

          yield* Effect.sleep(Duration.millis(1500));
          yield* openGate;
          yield* Fiber.join(fetching);

          const stalled = yield* negotiated(fileId, "starved", { stalled: true });

          assert.strictEqual(stalled.mode, "remux");
          assert.deepStrictEqual(stalled.connection, {
            limit: undefined,
            estimate: undefined,
            maxBitrate: undefined,
          });
        }).pipe(Effect.ensuring(openGate)),
      60_000,
    );
  });
});
