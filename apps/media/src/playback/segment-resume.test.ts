import { createHash } from "node:crypto";

import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { LibraryId, type MediaFileId } from "@lar-media/contracts/ids";
import { type ClientCapabilities, NegotiateResponse } from "@lar-media/contracts/media-playback";

import * as LibraryScanner from "../library/library-scanner.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable, qsvUsable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { signTestToken } from "../testing/test-tokens.ts";

const hasFfmpeg = await ffmpegAvailable();

const hasQsv = hasFfmpeg && (await qsvUsable());

const LIBRARY = LibraryId.make("segment-resume");

/** MPEG-2 with a keyframe every 12 frames, which no client below plays, so each gets an encode. */
const MPEG2 = ["-c:v", "mpeg2video", "-g", "12"];

/**
 * A source: its picture rate, its length, its container's arguments, and its picture's filters
 * after `NUMBERED` and encoder (MPEG-2 unless it says). Every picture carries its number, modulo
 * 25, in a 32 pixel square at its top left (`NUMBERED`), so a served picture is told by what it
 * shows, not only by its time.
 */
interface Source {
  readonly file: string;
  readonly rate: string;
  readonly seconds: number;
  readonly container: ReadonlyArray<string>;
  readonly filters: string;
  readonly video: ReadonlyArray<string>;
}

const source = (
  file: string,
  rate: string,
  seconds: number,
  container: ReadonlyArray<string> = [],
  filters = "",
  video: ReadonlyArray<string> = MPEG2,
): Source => ({ file, rate, seconds, container, filters, video });

/** At 59.94 fps from 0, a frame ends 0.68 ms under 16 s, which the next opens. */
const NTSC_60 = source("Ntsc Sixty (2018)/Ntsc Sixty (2018).mp4", "60000/1001", 20);

const NTSC_60_MATROSKA = source(
  "Ntsc Sixty Mkv (2018)/Ntsc Sixty Mkv (2018).mkv",
  "60000/1001",
  20,
);

/** At 29.97 fps a frame ends 0.37 ms under 33 s. */
const NTSC_30 = source("Ntsc Thirty (2019)/Ntsc Thirty (2019).mp4", "30000/1001", 36);

/** At 23.976 fps a frame ends 0.71 ms under 41 s. */
const FILM = source("Film Rate (2020)/Film Rate (2020).mp4", "24000/1001", 44);

const FILM_MATROSKA = source("Film Rate Mkv (2020)/Film Rate Mkv (2020).mkv", "24000/1001", 44);

/**
 * A first picture a frame in, as a B-frame of delay puts it: Matroska reads 0.042 for 1/24 s, a
 * third of a millisecond over the slot at 0.0417 that ffmpeg hands the encoder its frame on, and
 * so does every planned start after it.
 */
const LATE = source("Late Picture (2021)/Late Picture (2021).mkv", "24", 14, [
  "-output_ts_offset",
  String(1 / 24),
]);

/** MPEG-TS starts 1.4 s in; a keyframe every 12 frames, so a seek has pictures to decode to. */
const TRANSPORT = source("Transport (2022)/Transport (2022).ts", "25", 14);

/** A first picture 10 ms in at 24 fps: 0.24 of a frame after its slot on the encoder's grid. */
const OFF_GRID = source("Off Grid (2023)/Off Grid (2023).mkv", "24", 14, [
  "-output_ts_offset",
  "0.01",
]);

/** Gray pictures whose top left square's luma is 16 + 8 × (picture number mod 25). */
const NUMBERED = (rate: string, seconds: number) =>
  `color=c=gray:s=160x90:r=${rate}:d=${String(seconds)},format=yuv420p,` +
  `geq=lum='if(lt(X,32)*lt(Y,32),16+8*mod(N,25),128)':cb=128:cr=128`;

/** Picture and sound 8 ms in at 59.94 fps, 0.48 of a frame, Matroska's milliseconds. */
const TIE_ZONE = source("Tie Zone (2024)/Tie Zone (2024).mkv", "60000/1001", 14, [
  "-output_ts_offset",
  "0.008",
]);

/**
 * An MP4 whose last picture follows the one before by a tick, as muxers that leave the last
 * frame's duration out make it: its average rate reads 24.07, over its base rate of 24, which the
 * encoder runs at, and the probe takes the higher. In MPEG-4 Part 2, whose time base can be the
 * MP4's own.
 */
const SHORT_LAST = source(
  "Short Last (2025)/Short Last (2025).mp4",
  "24",
  14,
  ["-video_track_timescale", "12288"],
  ",settb=1/12288,setpts='if(eq(N,335),PTS-511,PTS)'",
  ["-c:v", "mpeg4", "-g", "12", "-fps_mode", "passthrough", "-enc_time_base:v", "1/12288"],
);

/** Writes `item` in the library, once, and scans it. */
const add = Effect.fn("SegmentResume.add")(function* (item: Source) {
  const workspace = yield* FixtureWorkspace.Service;
  const tools = yield* MediaTools.Service;
  const scanner = yield* LibraryScanner.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(workspace.root, "segment-resume");
  const file = path.join(root, item.file);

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
      NUMBERED(item.rate, item.seconds) + item.filters,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:sample_rate=48000:duration=${String(item.seconds)}`,
      ...item.video,
      "-c:a",
      "aac",
      ...item.container,
      file,
    ]);
  }

  yield* scanner.scan({ libraryId: LIBRARY, root, mode: "incremental" });

  return MemoryLibrary.fileIdOf(LIBRARY, item.file);
}, Effect.orDie);

const client = (codec: string, height = 1080): ClientCapabilities => ({
  containers: [],
  videoCodecs: [codec === "h264" ? { codec } : { codec, profiles: ["Main"] }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: height,
  hls: false,
  mse: true,
});

const decodeNegotiation = Schema.decodeUnknownEffect(Schema.toCodecJson(NegotiateResponse));

const Packets = Schema.fromJsonString(
  Schema.Struct({
    packets: Schema.Array(
      Schema.Struct({ pts_time: Schema.FiniteFromString, flags: Schema.String }),
    ),
  }),
);

const fetched = (url: string) =>
  HttpClient.get(url).pipe(
    Effect.flatMap((response) =>
      response.arrayBuffer.pipe(
        Effect.map((body) => ({ status: response.status, body: new Uint8Array(body) })),
      ),
    ),
    Effect.orDie,
  );

/** The body of a negotiation, or of a stop of a stream. */
type RequestBody =
  | {
      readonly token: string;
      readonly capabilities: ClientCapabilities;
      readonly startSeconds?: number;
    }
  | { readonly token: string; readonly streamId: string | undefined };

const posted = (url: string, body: RequestBody) =>
  HttpClient.execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
    Effect.flatMap((response) => response.json),
    Effect.orDie,
  );

/** The playlist's init segment and segments, each with where it starts by the durations listed. */
const segmentsOf = Effect.fn("SegmentResume.segmentsOf")(function* (playlistUrl: string) {
  const playlist = new URL(playlistUrl);
  const text = new TextDecoder().decode((yield* fetched(playlist.href)).body);
  const lines = text.split("\n");
  const init = /#EXT-X-MAP:URI="([^"]+)"/u.exec(text)?.[1] ?? "";
  const segments: Array<{ readonly url: string; readonly start: number }> = [];
  let start = 0;

  for (const [index, line] of lines.entries()) {
    const duration = /^#EXTINF:([\d.]+),/u.exec(line)?.[1];
    const uri = lines[index + 1];

    if (duration !== undefined && uri !== undefined) {
      segments.push({ url: new URL(uri, playlist).href, start });
      start += Number(duration);
    }
  }

  return { init: new URL(init, playlist).href, segments };
});

/** A picture of a served segment: its time, whether it is a keyframe, and the number it shows. */
interface Picture {
  readonly time: number;
  readonly key: boolean;
  readonly number: number;
}

/**
 * The numbers the squares of a file's video pictures show, in the order ffmpeg decodes them out:
 * from the mean luma of a patch inside the square (which stays inside it at 72 lines).
 */
const numbersIn = Effect.fn("SegmentResume.numbersIn")(function* (file: string) {
  const tools = yield* MediaTools.Service;

  const printed = yield* tools.ffmpeg([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-i",
    file,
    "-map",
    "0:v:0",
    "-vf",
    "crop=16:16:4:4,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file='pipe\\:1'",
    "-fps_mode",
    "passthrough",
    "-f",
    "null",
    "-",
  ]);

  return [...printed.matchAll(/YAVG=([\d.]+)/gu)].map(
    (match) => ((Math.round((Number(match[1]) - 16) / 8) % 25) + 25) % 25,
  );
});

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);

/**
 * Fails a served segment of which `read` pictures of `pictures` could be read, with what tells a
 * read cut short from bytes that do not decode: the same bytes read again, the segment fetched
 * again and read, and what ffmpeg says decoding them.
 */
const unreadable = Effect.fn("SegmentResume.unreadable")(function* (
  init: Uint8Array,
  url: string,
  file: string,
  served: Uint8Array,
  counts: { readonly read: number; readonly pictures: number },
) {
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* MediaTools.Service;
  const again = (yield* numbersIn(file)).length;
  const refetched = (yield* fetched(url)).body;
  const same = Buffer.from(refetched).equals(Buffer.from(served));
  const refetchedFile = yield* fs.makeTempFileScoped({ suffix: ".mp4" });

  yield* fs.writeFile(refetchedFile, Buffer.concat([init, refetched]));
  const refetchedRead = same ? again : (yield* numbersIn(refetchedFile)).length;

  const said = yield* tools
    .ffmpegLog([
      "-hide_banner",
      "-nostdin",
      "-v",
      "warning",
      "-i",
      file,
      "-map",
      "0:v:0",
      "-f",
      "null",
      "-",
    ])
    .pipe(
      Effect.catch((failed) =>
        Effect.succeed(`exit ${String(failed.exitCode)}: ${failed.stderrHead || failed.stderr}`),
      ),
    );

  const fetchedAgain = same
    ? "the same bytes"
    : `${String(refetched.byteLength)} other bytes (sha256 ${sha256(refetched)}), ${String(refetchedRead)} pictures read`;

  return assert.fail(
    `${url}: could not read every picture: ${String(counts.read)} of ${String(counts.pictures)}; ` +
      `the same ${String(served.byteLength)} bytes (sha256 ${sha256(served)}) read again: ${String(again)}; ` +
      `fetched again: ${fetchedAgain}; ffmpeg said: ${said.trim() === "" ? "nothing" : said.trim()}`,
  );
}, Effect.scoped);

/**
 * A served segment's video pictures, read with the init segment, in presentation order: each
 * time and keyframe flag from its packets, and the number its square shows (`numbersIn`). A
 * segment whose pictures cannot all be read fails as unreadable (`unreadable`), never as a count.
 */
const picturesOf = Effect.fn("SegmentResume.picturesOf")(function* (init: Uint8Array, url: string) {
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* MediaTools.Service;
  const served = yield* fetched(url);

  assert.strictEqual(served.status, 200, new TextDecoder().decode(served.body));
  const file = yield* fs.makeTempFileScoped({ suffix: ".mp4" });

  yield* fs.writeFile(file, Buffer.concat([init, served.body]));

  const { packets } = yield* Schema.decodeEffect(Packets)(
    yield* tools.ffprobe([
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "packet=pts_time,flags",
      "-of",
      "json",
      file,
    ]),
  );

  const numbers = yield* numbersIn(file);

  const times = packets
    .map((packet) => ({ time: packet.pts_time, key: packet.flags.startsWith("K") }))
    .toSorted((left, right) => left.time - right.time);

  if (numbers.length !== times.length) {
    return yield* unreadable(init, url, file, served.body, {
      read: numbers.length,
      pictures: times.length,
    });
  }

  return times.map(({ time, key }, index): Picture => ({
    time,
    key,
    number: numbers[index] ?? -1,
  }));
}, Effect.scoped);

/** How a resumed run's first picture follows the earlier run's last: by number, and in frames. */
interface Follows {
  readonly pictures: number;
  readonly frames: number;
}

/**
 * Plays `item` for `capabilities` from `startSeconds`, fetching the segments up to the one the
 * playlist lists at `resumeAt`, then stops that stream and starts one at `resumeAt`, whose run
 * starts at that segment, as a resume after the encoder is released or a seek starts one. (Left to
 * be released, the first stream's run may have made the segment already, which would serve its
 * copy.) The started run's first picture must be a keyframe and show the number after the earlier
 * run's last, a frame later, unless a known limit makes it `follows`.
 */
const resumes = Effect.fn("SegmentResume.resumes")(function* (
  item: Source,
  capabilities: ClientCapabilities,
  startSeconds: number,
  resumeAt: number,
  follows: Follows = { pictures: 1, frames: 1 },
) {
  const server = yield* MediaTestServer.Service;
  const fileId: MediaFileId = yield* add(item);
  const [numerator = "", denominator = "1"] = item.rate.split("/");
  const frame = Number(denominator) / Number(numerator);
  const token = signTestToken({ fid: fileId, sid: `resume-${item.file}-${String(resumeAt)}` });
  const local = (url: string) => url.replace(/^https?:\/\/[^/]+/u, server.baseUrl);

  const negotiated = yield* decodeNegotiation(
    yield* posted(`${server.baseUrl}/api/playback/negotiate`, {
      token,
      capabilities,
      startSeconds,
    }),
  ).pipe(Effect.orDie);

  const { init, segments } = yield* segmentsOf(local(negotiated.url));
  const initBytes = (yield* fetched(local(init))).body;
  const at = segments.findIndex((segment) => Math.abs(segment.start - resumeAt) < 0.001);
  const from = segments.findLastIndex((segment) => segment.start <= startSeconds + 0.001);

  assert.isAbove(at, from, `a segment listed at ${String(resumeAt)} s after the start`);
  let before: ReadonlyArray<Picture> = [];

  for (const segment of segments.slice(from, at)) {
    before = yield* picturesOf(initBytes, local(segment.url));
  }

  yield* posted(`${server.baseUrl}/api/playback/stop`, { token, streamId: negotiated.streamId });

  const resumedToken = signTestToken({
    fid: fileId,
    sid: `resumed-${item.file}-${String(resumeAt)}`,
  });

  const started = yield* decodeNegotiation(
    yield* posted(`${server.baseUrl}/api/playback/negotiate`, {
      token: resumedToken,
      capabilities,
      startSeconds: resumeAt,
    }),
  ).pipe(Effect.orDie);

  const again = yield* segmentsOf(local(started.url));
  const segment = again.segments.find((each) => Math.abs(each.start - resumeAt) < 0.001);

  assert.isDefined(segment, `the stream started at ${String(resumeAt)} s lists a segment there`);
  const resumed = yield* picturesOf((yield* fetched(local(again.init))).body, local(segment.url));
  const last = before.at(-1);
  const [first] = resumed;
  const where = `${item.file}, resumed at ${String(resumeAt)} s`;

  assert.isDefined(last, where);
  assert.isDefined(first, where);
  assert.isTrue(first.key, `${where}: the resumed run opens on a keyframe`);
  assert.strictEqual(
    first.number,
    (last.number + follows.pictures) % 25,
    `${where}: its first picture shows ${String(first.number)} after the last before, ${String(last.number)}`,
  );
  assert.approximately(
    first.time - last.time,
    frame * follows.frames,
    frame / 2,
    `${where}: its first picture, ${first.time.toFixed(6)}, follows the last before, ${last.time.toFixed(6)}`,
  );
  yield* posted(`${server.baseUrl}/api/playback/stop`, {
    token: resumedToken,
    streamId: started.streamId,
  });
});

/**
 * Plays `item` for `capabilities` from `startSeconds` and reads every segment from the one that
 * holds it: each opens on a keyframe, and no segment's second picture is one.
 */
const playsThrough = Effect.fn("SegmentResume.playsThrough")(function* (
  item: Source,
  capabilities: ClientCapabilities,
  position?: number,
) {
  const startSeconds = position ?? 0;
  const server = yield* MediaTestServer.Service;
  const fileId: MediaFileId = yield* add(item);
  const token = signTestToken({ fid: fileId, sid: `through-${item.file}-${String(startSeconds)}` });
  const local = (url: string) => url.replace(/^https?:\/\/[^/]+/u, server.baseUrl);

  const negotiated = yield* decodeNegotiation(
    yield* posted(`${server.baseUrl}/api/playback/negotiate`, {
      token,
      capabilities,
      startSeconds,
    }),
  ).pipe(Effect.orDie);

  const { init, segments } = yield* segmentsOf(local(negotiated.url));
  const initBytes = yield* fetched(local(init));
  const from = segments.findLastIndex((segment) => segment.start <= startSeconds + 0.001);

  assert.strictEqual(initBytes.status, 200, `${item.file}: init segment`);

  for (const segment of segments.slice(from)) {
    const pictures = yield* picturesOf(initBytes.body, local(segment.url));
    const where = `${item.file}, the segment at ${segment.start.toFixed(3)} s`;

    assert.isTrue(pictures[0]?.key, `${where}: opens on a keyframe`);
    assert.isFalse(pictures[1]?.key ?? false, `${where}: its second picture is no keyframe`);
  }

  yield* posted(`${server.baseUrl}/api/playback/stop`, { token, streamId: negotiated.streamId });
});

const h264 = client("h264");

describe.skipIf(!hasFfmpeg)("a segment a run starts at", () => {
  layer(MediaTestServer.layer({ STREAM_IDLE_SECONDS: "1" }), {
    excludeTestServices: true,
    timeout: "180 seconds",
  })((it) => {
    for (const [item, startSeconds, resumeAt] of [
      [NTSC_60, 0, 16],
      [NTSC_60_MATROSKA, 0, 16],
      [NTSC_30, 32, 33],
      [FILM, 40, 41],
      [FILM_MATROSKA, 40, 41],
      [SHORT_LAST, 0, 4],
    ] as const) {
      it.effect(
        `opens on the picture the earlier run stopped before: ${item.file} at ${String(resumeAt)} s`,
        () => resumes(item, h264, startSeconds, resumeAt),
        120_000,
      );
    }

    // MPEG-TS has no keyframe index: a seek lands among a GOP's pictures and decoding resumes at
    // the next keyframe, 9.60 here, where the earlier run stopped after 9.40, so a run started at
    // that segment misses the four pictures between. Seeking a GOP earlier and trimming to where
    // the run reads from in the filter graph would mend it; this test then fails, and its four
    // missing pictures become none.
    it.effect(
      `misses the four pictures before the next keyframe: ${TRANSPORT.file} at 8 s`,
      () => resumes(TRANSPORT, h264, 0, 8, { pictures: 5, frames: 5 }),
      120_000,
    );

    // A planned start over the slot its picture goes to: the run from the start keys the next
    // frame, the first whose slot is at or after the forced start, so the earlier run serves the
    // start's picture last, and a run started at the segment keeps it first. That picture comes
    // twice, at its own time; none is lost. A rule that opens both runs on one frame would mend it;
    // these tests then fail, and their repeated picture becomes the next.
    for (const item of [LATE, TIE_ZONE]) {
      it.effect(
        `shows the earlier run's last picture again over its slot: ${item.file} at 4 s`,
        () => resumes(item, h264, 0, 4, { pictures: 0, frames: 0 }),
        120_000,
      );
    }

    it.effect(
      "plays a source 8 ms off the grid as AV1 from the CPU, started at a position",
      () => playsThrough(TIE_ZONE, client("av1"), 2.5),
      120_000,
    );

    it.effect(
      "plays a source a quarter of a frame off the grid as AV1 from the CPU, every segment opening on a keyframe",
      () => playsThrough(OFF_GRID, client("av1")),
      120_000,
    );
  });

  describe.runIf(hasQsv)("on Quick Sync, scaled, so the chain restates the rate", () => {
    const device = process.env["QSV_DEVICE"] ?? "/dev/dri/renderD128";

    layer(
      MediaTestServer.layer({
        STREAM_IDLE_SECONDS: "1",
        FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
        HARDWARE_ACCELERATION: "qsv",
        QSV_DEVICE: device,
      }),
      { excludeTestServices: true, timeout: "180 seconds" },
    )((it) => {
      it.effect(
        "opens on the picture the earlier run stopped before at 16 s of a 59.94 fps source",
        () => resumes(NTSC_60, client("hevc", 72), 0, 16),
        120_000,
      );
    });
  });
});
