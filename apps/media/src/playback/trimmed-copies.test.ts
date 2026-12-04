import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { LibraryId, type MediaFileId } from "@lar-media/contracts/ids";
import { type ClientCapabilities, NegotiateResponse } from "@lar-media/contracts/media-playback";

import * as LibraryScanner from "../library/library-scanner.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { signTestToken } from "../testing/test-tokens.ts";

const hasFfmpeg = await ffmpegAvailable();

const TOOLS = {
  FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
  FFPROBE_PATH: process.env["FFPROBE_PATH"] ?? "ffprobe",
};

const TRIMS = LibraryId.make("trims");

const QUIET = ["-hide_banner", "-nostdin", "-v", "error", "-y"];

/** A browser that takes HLS alone, so an MP4 reaches it copied, never as stored: H.264 alone. */
const h264HlsOnly: ClientCapabilities = {
  containers: [],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: true,
};

/** A browser that takes HLS alone, so an MP4 reaches it copied, never as stored: HEVC in `range`. */
const hlsOnly = (range: "hdr10" | "hlg"): ClientCapabilities => ({
  containers: [],
  videoCodecs: [
    { codec: "h264", maxBitDepth: 8 },
    { codec: "hevc", profiles: ["Main", "Main 10"], maxBitDepth: 10, dynamicRanges: [range] },
  ],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: true,
});

/** What a source is coded as: HEVC Main 10 in PQ or HLG over BT.2020, or 8-bit H.264 in SDR. */
type Kind = "smpte2084" | "arib-std-b67" | "h264";

/**
 * Eight seconds of `kind` at 24 fps showing the bars (`PICTURE`), a key frame every two seconds in
 * open GOPs (whose leading pictures follow each key frame but are shown before it), with AAC
 * sound, in MP4: the source each trim is copied from.
 */
const sourceOf = Effect.fn("TrimmedCopies.sourceOf")(function* (root: string, kind: Kind) {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, "sources", `${kind}.mp4`);

  if (yield* fs.exists(file)) return file;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });

  yield* tools.ffmpeg([
    ...QUIET,
    "-f",
    "lavfi",
    "-i",
    BARS,
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=8",
    ...(kind === "h264"
      ? [
          "-vf",
          "format=yuv420p",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-x264-params",
          "keyint=48:min-keyint=48:scenecut=0:bframes=3:open-gop=1",
        ]
      : [
          "-vf",
          `setparams=color_primaries=bt2020:color_trc=${kind}:colorspace=bt2020nc,format=yuv420p10le`,
          "-c:v",
          "libx265",
          "-preset",
          "ultrafast",
          "-tag:v",
          "hvc1",
          "-x265-params",
          "log-level=error:keyint=48:min-keyint=48:scenecut=0:bframes=3:open-gop=1",
        ]),
    "-c:a",
    "aac",
    file,
  ]);

  return file;
});

/**
 * Where a trim starts reading its source (`-ss`) and how long it runs (`-t`), in seconds; with
 * `videoOnly`, it keeps the picture alone.
 */
interface Cut {
  readonly from?: string;
  readonly length?: string;
  readonly videoOnly?: true;
}

/**
 * `name` in the trims library, copied from the `kind` source with `cut` as `-c copy` writes a
 * trim, once, and scanned.
 */
const added = Effect.fn("TrimmedCopies.added")(function* (name: string, kind: Kind, cut: Cut) {
  const workspace = yield* FixtureWorkspace.Service;
  const tools = yield* MediaTools.Service;
  const scanner = yield* LibraryScanner.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(workspace.root, "trims");
  const library = path.join(root, "library");
  const file = path.join(library, name);

  if (!(yield* fs.exists(file))) {
    const source = yield* sourceOf(root, kind);

    yield* fs.makeDirectory(library, { recursive: true });
    yield* tools.ffmpeg([
      ...QUIET,
      ...(cut.from === undefined ? [] : ["-ss", cut.from]),
      "-i",
      source,
      ...(cut.length === undefined ? [] : ["-t", cut.length]),
      ...(cut.videoOnly === true ? ["-map", "0:v"] : []),
      "-c",
      "copy",
      file,
    ]);
  }

  yield* scanner.scan({ libraryId: TRIMS, root: library, mode: "incremental" });

  return { fileId: MemoryLibrary.fileIdOf(TRIMS, name), path: file };
}, Effect.orDie);

const Refusal = Schema.Struct({ reason: Schema.optionalKey(Schema.String) });

const decodeNegotiation = Schema.decodeUnknownEffect(Schema.toCodecJson(NegotiateResponse));

/** The sources' pictures: picture `n` of the source shows a bright bar at columns `3n` to `3n + 2`. */
const PICTURE = { width: 640, height: 64, bar: 3 } as const;

const BARS = `color=c=black:s=${String(PICTURE.width)}x${String(PICTURE.height)}:r=24:d=8,format=yuv420p,geq=lum='if(between(X,${String(PICTURE.bar)}*N,${String(PICTURE.bar)}*N+${String(PICTURE.bar - 1)}),235,16)':cb=128:cr=128`;

/**
 * Which picture of the source the first picture `file` shows is, read from its bar: the centre of
 * the columns brighter than halfway, which a copy, an encode, and a tone map all keep in place.
 */
const firstPictureOf = Effect.fn("TrimmedCopies.firstPictureOf")(function* (file: string) {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const out = yield* fs.makeTempFileScoped({ suffix: ".gray" });

  yield* tools.ffmpeg([
    ...QUIET,
    "-i",
    file,
    "-map",
    "0:v:0",
    "-fps_mode",
    "passthrough",
    "-frames:v",
    "1",
    "-vf",
    "format=gray",
    "-f",
    "rawvideo",
    out,
  ]);

  const bytes = yield* fs.readFile(out);

  const columns = Array.from({ length: PICTURE.width }, (_, column) => {
    let total = 0;

    for (let row = 0; row < PICTURE.height; row += 1)
      total += bytes[row * PICTURE.width + column] ?? 0;

    return total / PICTURE.height;
  });

  const middle = (Math.max(...columns) + Math.min(...columns)) / 2;
  const bright = columns.flatMap((level, column) => (level > middle ? [column] : []));
  const centre = bright.reduce((total, column) => total + column, 0) / bright.length;

  return Math.round((centre - (PICTURE.bar - 1) / 2) / PICTURE.bar);
}, Effect.scoped);

/** The status and body of `url`. */
const fetched = (url: string) =>
  HttpClient.get(url).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.arrayBuffer, (body) => ({
        status: response.status,
        body: new Uint8Array(body),
      })),
    ),
    Effect.orDie,
  );

/**
 * How `file` reaches `client` when it asks to start at `startSeconds`: the answer's mode and range;
 * how many segments, from the one holding `startSeconds` to the last, are served; when the
 * playlist's length is not the answer's `durationSeconds`, both; and from the start, whether the
 * first picture the stream shows is the first `stored`, the file itself, shows.
 */
const playedThrough = Effect.fn("TrimmedCopies.playedThrough")(function* (
  file: MediaFileId,
  stored: string,
  client: ClientCapabilities,
  name: string,
  startSeconds: number,
) {
  const server = yield* MediaTestServer.Service;
  const fs = yield* FileSystem.FileSystem;
  const token = signTestToken({ fid: file, sid: name });
  const local = (url: string) => url.replace(/^https?:\/\/[^/]+/u, server.baseUrl);

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ token, capabilities: client, startSeconds }),
    ),
  ).pipe(Effect.orDie);

  const body = yield* response.json.pipe(Effect.orDie);

  if (response.status !== 200) {
    const reason = (yield* Schema.decodeUnknownEffect(Refusal)(body).pipe(Effect.orDie)).reason;

    return `refused ${reason ?? String(response.status)}`;
  }

  const answer = yield* decodeNegotiation(body).pipe(Effect.orDie);

  if (answer.mode === "direct") return "direct";
  const playlist = new URL(local(answer.url));
  const text = new TextDecoder().decode((yield* fetched(playlist.href)).body);
  const lines = text.split("\n");

  const segments = lines.flatMap((line, index) => {
    const duration = /^#EXTINF:([\d.]+),/u.exec(line)?.[1];
    const uri = lines[index + 1];

    return duration === undefined || uri === undefined ? [] : [{ duration: Number(duration), uri }];
  });

  const starts = segments.map((_, index) =>
    segments.slice(0, index).reduce((total, segment) => total + segment.duration, 0),
  );

  const first = Math.max(
    0,
    starts.findLastIndex((start) => start <= startSeconds + 1e-6),
  );

  const init = yield* fetched(
    new URL(/#EXT-X-MAP:URI="([^"]+)"/u.exec(text)?.[1] ?? "", playlist).href,
  );

  const parts: Array<Uint8Array> = [];

  for (const segment of segments.slice(first)) {
    const part = yield* fetched(new URL(segment.uri, playlist).href);

    if (part.status !== 200 || part.body.byteLength === 0) break;
    parts.push(part.body);
  }

  // Each answer holds a stream slot until it is stopped.
  yield* HttpClient.execute(
    HttpClientRequest.post(`${server.baseUrl}/api/playback/stop`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ token, streamId: answer.streamId }),
    ),
  ).pipe(Effect.orDie);

  const wanted = segments.length - first;
  const length = segments.reduce((total, segment) => total + segment.duration, 0);

  const served =
    parts.length === wanted
      ? "every segment"
      : `${String(parts.length)} of ${String(wanted)} segments`;

  const mismatch =
    Math.abs(length - answer.durationSeconds) > 0.001
      ? `, playlist ${length.toFixed(3)} s for ${answer.durationSeconds.toFixed(3)} s`
      : "";

  const said = `${answer.mode} says ${answer.video.dynamicRange}, ${served}${mismatch}`;
  const shown = Option.fromNullishOr(parts[0]);

  if (startSeconds > 0 || Option.isNone(shown) || init.status !== 200) return said;
  const head = yield* fs.makeTempFileScoped({ suffix: ".mp4" });

  yield* fs.writeFile(head, Buffer.concat([init.body, shown.value]));

  const begins = yield* firstPictureOf(head);
  const own = yield* firstPictureOf(stored);

  return begins === own
    ? `${said}, starting on the file's first picture`
    : `${said}, starting on picture ${String(begins)} where the file starts on ${String(own)}`;
}, Effect.scoped);

/** A copy served to its end. */
const copied = "remux says hdr10, every segment";

/** A copy of SDR served to its end. */
const copiedSdr = "remux says sdr, every segment";

/** An encode served to its end. */
const encoded = "transcode-software says sdr, every segment";

/** From the start, either starts on the file's first picture. */
const fromItsStart = (answer: string) => `${answer}, starting on the file's first picture`;

describe.skipIf(!hasFfmpeg)("trimmed files as each client receives them", () => {
  layer(MediaTestServer.layer(TOOLS), { excludeTestServices: true, timeout: "180 seconds" })(
    (it) => {
      it.effect(
        "never copies a file whose edit list hides pictures, and serves every other trim to its end, from the start and after a seek",
        () =>
          Effect.gen(function* () {
            const answers: Record<string, string> = {};

            // A cut on or off a frame boundary, at one end or both, and at a key frame, whose
            // open GOP's leading pictures the edit list hides too; Matroska keeps no edit list,
            // and with sound it times those pictures.
            for (const [name, kind, cut, seek] of [
              ["untrimmed.mp4", "smpte2084", {}, 5],
              ["on-frame.mp4", "smpte2084", { from: "2.5" }, 3],
              ["off-frame.mp4", "smpte2084", { from: "2.52" }, 3],
              ["both-ends.mp4", "smpte2084", { from: "2.52", length: "3.01" }, 1.5],
              ["at-key-frame.mp4", "smpte2084", { from: "2.0" }, 3],
              ["end.mp4", "smpte2084", { length: "5.01" }, 3],
              ["off-frame.mkv", "smpte2084", { from: "2.52" }, 3],
              ["off-frame video only.mkv", "smpte2084", { from: "2.52", videoOnly: true }, 3],
              ["hlg-off-frame.mp4", "arib-std-b67", { from: "2.52" }, 3],
              ["h264 untrimmed.mp4", "h264", {}, 5],
              ["h264 off-frame.mp4", "h264", { from: "2.52" }, 3],
              ["h264 off-frame video only.mkv", "h264", { from: "2.52", videoOnly: true }, 3],
            ] as const) {
              const { fileId, path } = yield* added(name, kind, cut);

              const client =
                kind === "h264" ? h264HlsOnly : hlsOnly(kind === "smpte2084" ? "hdr10" : "hlg");

              answers[name] = yield* playedThrough(fileId, path, client, `${name}-start`, 0);
              answers[`${name} after a seek`] = yield* playedThrough(
                fileId,
                path,
                client,
                `${name}-seek`,
                seek,
              );
            }

            // The Matroska trim's first picture is its first keyframe, shown after its sound
            // starts: the open GOP's leading pictures before it reference pictures the trim left
            // out, so no decoder shows them.
            assert.deepStrictEqual(answers, {
              "untrimmed.mp4": fromItsStart(copied),
              "untrimmed.mp4 after a seek": copied,
              "on-frame.mp4": fromItsStart(encoded),
              "on-frame.mp4 after a seek": encoded,
              "off-frame.mp4": fromItsStart(encoded),
              "off-frame.mp4 after a seek": encoded,
              "both-ends.mp4": fromItsStart(encoded),
              "both-ends.mp4 after a seek": encoded,
              "at-key-frame.mp4": fromItsStart(encoded),
              "at-key-frame.mp4 after a seek": encoded,
              "end.mp4": fromItsStart(copied),
              "end.mp4 after a seek": copied,
              "off-frame.mkv": fromItsStart(copied),
              "off-frame.mkv after a seek": copied,
              // Video alone, the trim keeps those leading pictures with no time, which a copy would
              // time before the keyframe, and a browser would drop with every picture to the next.
              // ffmpeg drops them when it decodes a copy too, so the first picture cannot tell a
              // copy from an encode here: these rows rest on the answer's mode.
              "off-frame video only.mkv": fromItsStart(encoded),
              "off-frame video only.mkv after a seek": encoded,
              "hlg-off-frame.mp4": fromItsStart(encoded),
              "hlg-off-frame.mp4 after a seek": encoded,
              "h264 untrimmed.mp4": fromItsStart(copiedSdr),
              "h264 untrimmed.mp4 after a seek": copiedSdr,
              "h264 off-frame.mp4": fromItsStart(encoded),
              "h264 off-frame.mp4 after a seek": encoded,
              "h264 off-frame video only.mkv": fromItsStart(encoded),
              "h264 off-frame video only.mkv after a seek": encoded,
            });
          }),
        300_000,
      );
    },
  );
});
