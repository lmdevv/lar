import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { LibraryId, type MediaFileId } from "@lar-media/contracts/ids";
import {
  type ClientCapabilities,
  NegotiateResponse,
  SeekResponse,
} from "@lar-media/contracts/media-playback";

import * as LibraryScanner from "../library/library-scanner.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import * as MediaTools from "../media/media-tools.ts";
import {
  ffmpegAvailable,
  qsvUsable,
  testRtx3090,
  vaapiUsable,
} from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { signTestToken } from "../testing/test-tokens.ts";

const hasFfmpeg = await ffmpegAvailable();

const hasQsv = hasFfmpeg && (await qsvUsable());

const hasVaapi = hasFfmpeg && (await vaapiUsable());

/** The tools the server runs: `FFMPEG_PATH` and `FFPROBE_PATH` when set, to try another build. */
const TOOLS = {
  FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
  FFPROBE_PATH: process.env["FFPROBE_PATH"] ?? "ffprobe",
};

const SOURCES = LibraryId.make("interlaced");

const SECONDS = 6;

const FRAME = 1 / 25;

/** One AAC frame of the sources' 48 kHz audio. */
const AUDIO_FRAME = 1024 / 48_000;

const WIDTH = 720;

const HEIGHT = 576;

/** How far the box moves each field, the distance after which it starts again, and its width. */
const BOX = { step: 8, run: 640, width: 48, top: 192, height: 192 } as const;

/** Rows inside the box, where its position is read. */
const ROWS = { from: 250, to: 330 } as const;

/**
 * Fifty pictures a second of a white box on black moving `BOX.step` pixels each, woven by `weave`
 * into 25 frames of two fields.
 */
const movingBox = (weave: string): string =>
  [
    `color=c=black:s=${String(WIDTH)}x${String(HEIGHT)}:r=50:d=${String(SECONDS)}[ground]`,
    `color=c=white:s=${String(BOX.width)}x${String(BOX.height)}:r=50:d=${String(SECONDS)}[box]`,
    `[ground][box]overlay=x='mod(n*${String(BOX.step)},${String(BOX.run)})':y=${String(BOX.top)},${weave}[out0]`,
  ].join(";");

const TOP_FIRST = movingBox("tinterlace=interleave_top,setfield=tff");

const BOTTOM_FIRST = movingBox("tinterlace=interleave_bottom,setfield=bff");

const TONE = [
  "-f",
  "lavfi",
  "-i",
  `sine=frequency=440:sample_rate=48000:duration=${String(SECONDS)}`,
];

const QUIET = ["-hide_banner", "-nostdin", "-v", "error", "-y"];

/** Plays H.264 alone, so anything else is encoded to it. */
const h264Browser: ClientCapabilities = {
  containers: [],
  videoCodecs: [{ codec: "h264" }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: false,
  mse: true,
};

/** Plays HEVC alone, so even H.264 is encoded, and a CPU may encode HEVC for it. */
const hevcDevice: ClientCapabilities = {
  containers: [],
  videoCodecs: [{ codec: "hevc", profiles: ["Main"] }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: true,
  mse: false,
};

/** Soft telecine of the MPEG-2 elementary stream in file `from`, written to file `to`. */
class Pulldown {
  readonly from: string;
  readonly to: string;

  constructor(from: string, to: string) {
    this.from = from;
    this.to = to;
  }
}

/** One step that writes a fixture: the arguments of an ffmpeg run, or a soft telecine. */
type Step = ReadonlyArray<string> | Pulldown;

/** The 3:2 order of soft telecine, picture by picture: top field first, first field repeated. */
const CADENCE = [
  { topFirst: true, repeat: true },
  { topFirst: false, repeat: false },
  { topFirst: false, repeat: true },
  { topFirst: true, repeat: false },
] as const;

/**
 * `stream`, a progressive MPEG-2 elementary stream at 23.976 frames a second, soft telecined as a
 * film's DVD is: its sequence says 29.97 frames a second and interlaced, and each picture, still
 * progressive, carries the top-first and repeat-first-field flags of the 3:2 order. Only header
 * bits change, as a DVD authoring tool's pulldown does.
 */
const softTelecined = (stream: Uint8Array): Uint8Array => {
  const out = Uint8Array.from(stream);

  const set = (bit: number, on: boolean) => {
    const index = Math.floor(bit / 8);
    const mask = 0x80 >> (bit % 8);
    const byte = out[index] ?? 0;

    out[index] = on ? byte | mask : byte & ~mask;
  };

  let picture = 0;

  for (let at = 0; at + 8 < out.length; at += 1) {
    if (out[at] === 0 && out[at + 1] === 0 && out[at + 2] === 1) {
      const code = out[at + 3];
      const extension = (out[at + 4] ?? 0) >> 4;

      if (code === 0xb3) {
        // The sequence header's frame rate code, 4: 30000/1001.
        out[at + 7] = ((out[at + 7] ?? 0) & 0xf0) | 4;
      } else if (code === 0xb5 && extension === 1) {
        // The sequence extension's progressive_sequence, after the profile and level.
        set((at + 5) * 8 + 4, false);
      } else if (code === 0xb5 && extension === 8) {
        // The picture coding extension: top_field_first after the f-codes, DC precision, and
        // picture structure, repeat_first_field six bits on.
        const flags = (at + 4) * 8 + 4 + 16 + 2 + 2;
        const { topFirst, repeat } = CADENCE[picture % CADENCE.length] ?? CADENCE[0];

        set(flags, topFirst);
        set(flags + 6, repeat);
        picture += 1;
      }
    }
  }

  return out;
};

interface Fixture {
  readonly key: string;
  readonly name: string;
  readonly file: string;
  /** The steps that write it, each given its output path. */
  readonly runs: (output: string) => ReadonlyArray<Step>;
  readonly client: ClientCapabilities;
  readonly codec: "h264" | "hevc";
  /** The frames a second its stream says it shows, which the output keeps. */
  readonly rate: number;
  /** Whether its frames are fields of a moving box to measure, or progressive pictures. */
  readonly frames: "woven" | "progressive";
  /** The field each frame shows first. */
  readonly first: "top" | "bottom";
  readonly audio: boolean;
  /**
   * Whether pictures repeat a field. Quick Sync's deinterlacer refuses such a picture ("Error
   * querying VPP params: unsupported" at the first, "undefined behavior" later), so the stream's
   * recovery deinterlaces the file on the CPU between Quick Sync's decode and encode.
   */
  readonly repeatsFields?: true;
}

/** MPEG-2 coded as fields, top first; ffmpeg's Matroska says `tb`, top coded, bottom shown. */
const topFirst: Fixture = {
  key: "top",
  name: "top-field-first MPEG-2 in Matroska",
  file: "Woven Top (2001)/Woven Top (2001).mkv",
  runs: (output) => [
    [
      ...QUIET,
      "-f",
      "lavfi",
      "-i",
      TOP_FIRST,
      ...TONE,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:v",
      "mpeg2video",
      "-flags",
      "+ildct+ilme",
      "-q:v",
      "2",
      "-g",
      "12",
      "-c:a",
      "aac",
      output,
    ],
  ],
  client: h264Browser,
  codec: "h264",
  rate: 25,
  frames: "woven",
  first: "top",
  audio: true,
};

/** H.264 coded as fields, bottom first, in MP4, which ffprobe reads as `tt`: the container lies. */
const bottomFirst: Fixture = {
  key: "bottom",
  name: "bottom-field-first H.264 in MP4 that reads as top first",
  file: "Woven Bottom (2002)/Woven Bottom (2002).mp4",
  runs: (output) => [
    [
      ...QUIET,
      "-f",
      "lavfi",
      "-i",
      BOTTOM_FIRST,
      ...TONE,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-flags",
      "+ildct",
      "-g",
      "25",
      "-c:a",
      "aac",
      output,
    ],
  ],
  client: hevcDevice,
  codec: "hevc",
  rate: 25,
  frames: "woven",
  first: "bottom",
  audio: true,
};

/** Progressive H.264 in Matroska flagged top field first: every frame is a whole picture. */
const flaggedProgressive: Fixture = {
  key: "flagged",
  name: "progressive H.264 flagged interlaced",
  file: "Flagged Progressive (2003)/Flagged Progressive (2003).mkv",
  runs: (output) => [
    [
      ...QUIET,
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=720x576:r=25:d=${String(SECONDS)}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-g",
      "25",
      `${output}.part.mkv`,
    ],
    [...QUIET, "-i", `${output}.part.mkv`, "-c", "copy", "-field_order", "tt", output],
  ],
  client: hevcDevice,
  codec: "hevc",
  rate: 25,
  frames: "progressive",
  first: "top",
  audio: false,
};

/**
 * A film soft telecined on a DVD, in Matroska flagged top field first as the rip's stream says:
 * every picture is progressive, a 23.976 frames a second picture shown in 3:2 order by its flags.
 */
const softTelecine: Fixture = {
  key: "telecine",
  name: "soft-telecined MPEG-2 flagged interlaced",
  file: "Soft Telecine (2005)/Soft Telecine (2005).mkv",
  runs: (output) => [
    [
      ...QUIET,
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=720x480:r=24000/1001:d=${String(SECONDS)}`,
      "-c:v",
      "mpeg2video",
      "-q:v",
      "2",
      "-g",
      "12",
      "-bf",
      "0",
      "-f",
      "mpeg2video",
      `${output}.m2v`,
    ],
    new Pulldown(`${output}.m2v`, `${output}.pulled.m2v`),
    // The program stream gives each picture the time its fields show it at.
    [
      ...QUIET,
      "-fflags",
      "+genpts",
      "-i",
      `${output}.pulled.m2v`,
      "-c",
      "copy",
      "-f",
      "vob",
      `${output}.mpg`,
    ],
    [...QUIET, "-i", `${output}.mpg`, "-c", "copy", "-field_order", "tt", output],
  ],
  client: h264Browser,
  codec: "h264",
  // The sequence's 29.97: the output shows a picture again where its flags repeat a field.
  rate: 30_000 / 1001,
  frames: "progressive",
  first: "top",
  audio: false,
  repeatsFields: true,
};

/** MPEG-4 Part 2 coded as fields in AVI, which says nothing of fields: only its frames do. */
const unflagged: Fixture = {
  key: "avi",
  name: "interlaced MPEG-4 in AVI without a field order",
  file: "Fields In Avi (2004)/Fields In Avi (2004).avi",
  runs: (output) => [
    [
      ...QUIET,
      "-f",
      "lavfi",
      "-i",
      TOP_FIRST,
      "-c:v",
      "mpeg4",
      "-flags",
      "+ildct+ilme",
      "-q:v",
      "2",
      output,
    ],
  ],
  client: h264Browser,
  codec: "h264",
  rate: 25,
  frames: "woven",
  first: "top",
  audio: false,
};

const FIXTURES: ReadonlyArray<Fixture> = [
  topFirst,
  bottomFirst,
  flaggedProgressive,
  softTelecine,
  unflagged,
];

/** Writes `fixture` in the sources library, once, scans it, and answers its file and path. */
const added = Effect.fn("Deinterlace.added")(function* (fixture: Fixture) {
  const workspace = yield* FixtureWorkspace.Service;
  const tools = yield* MediaTools.Service;
  const scanner = yield* LibraryScanner.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(workspace.root, "interlaced");
  const file = path.join(root, fixture.file);

  if (!(yield* fs.exists(file))) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });

    for (const step of fixture.runs(file)) {
      if (step instanceof Pulldown) {
        yield* fs.writeFile(step.to, softTelecined(yield* fs.readFile(step.from)));
      } else {
        yield* tools.ffmpeg(step);
      }
    }
  }

  yield* scanner.scan({ libraryId: SOURCES, root, mode: "incremental" });

  return { fileId: MemoryLibrary.fileIdOf(SOURCES, fixture.file), source: file };
}, Effect.orDie);

const decodeNegotiation = Schema.decodeUnknownEffect(Schema.toCodecJson(NegotiateResponse));

const decodeSeek = Schema.decodeUnknownEffect(Schema.toCodecJson(SeekResponse));

/** The body of a negotiation, or of a seek or stop of a stream. */
type RequestBody =
  | { readonly token: string; readonly capabilities: ClientCapabilities }
  | { readonly token: string; readonly streamId: string; readonly positionSeconds?: number };

const posted = (url: string, body: RequestBody) =>
  HttpClient.execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
    Effect.flatMap((response) => response.json),
    Effect.orDie,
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

/** The playlist's init segment and segments, with the time each segment starts at. */
const segmentsOf = Effect.fn("Deinterlace.segmentsOf")(function* (playlistUrl: string) {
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

  return { init: new URL(init, playlist).href, segments, end: start };
});

/** `parts` written one after another into a file of the scope's. */
const joined = Effect.fn("Deinterlace.joined")(function* (parts: ReadonlyArray<Uint8Array>) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.makeTempFileScoped({ suffix: ".mp4" });

  yield* fs.writeFile(file, Buffer.concat(parts));

  return file;
});

const Packets = Schema.fromJsonString(
  Schema.Struct({
    packets: Schema.Array(
      Schema.Struct({
        pts_time: Schema.FiniteFromString,
        dts_time: Schema.FiniteFromString,
        flags: Schema.String,
        pos: Schema.FiniteFromString,
        size: Schema.FiniteFromString,
      }),
    ),
  }),
);

/** The packets of `file`'s first stream of `kind` (`v`, `a`), in decoding order. */
const packetsOf = Effect.fn("Deinterlace.packetsOf")(function* (file: string, kind: "v" | "a") {
  const tools = yield* MediaTools.Service;

  const output = yield* tools.ffprobe([
    "-v",
    "error",
    "-select_streams",
    `${kind}:0`,
    "-show_entries",
    "packet=pts_time,dts_time,flags,pos,size",
    "-of",
    "json",
    file,
  ]);

  return (yield* Schema.decodeEffect(Packets)(output)).packets;
}, Effect.orDie);

/** The fMP4 samples have four-byte NAL lengths. A sync flag alone also permits a non-IDR picture. */
const hasIdr = (sample: Buffer, codec: Fixture["codec"]): boolean => {
  for (let at = 0; at + 4 < sample.length; at += 4 + sample.readUInt32BE(at)) {
    const header = sample.readUInt8(at + 4);

    if (codec === "h264") {
      if ((header & 31) === 5) return true;
    } else {
      const type = (header >> 1) & 63;

      if (type === 19 || type === 20) return true;
    }
  }

  return false;
};

/**
 * The share of `file`'s frames ffmpeg's `idet` finds interlaced, of those it decides either way,
 * by its decision over several frames. A frame counts interlaced when one field timing fits it
 * half again better than the other, as the hardware grid reads it: at `idet`'s default 4 %, Quick
 * Sync's motion-adaptive output, with no combing left, reads interlaced on half its frames.
 */
const interlacedShare = Effect.fn("Deinterlace.interlacedShare")(
  function* (file: string) {
    const tools = yield* MediaTools.Service;
    const fs = yield* FileSystem.FileSystem;
    const log = yield* fs.makeTempFileScoped({ suffix: ".txt" });

    yield* tools.ffmpeg([
      ...QUIET,
      "-i",
      file,
      "-map",
      "0:v:0",
      "-vf",
      `idet=intl_thres=1.5,metadata=mode=print:key=lavfi.idet.multiple.current_frame:file=${log}`,
      "-f",
      "null",
      "-",
    ]);

    const printed = yield* fs.readFileString(log);
    const decisions = [...printed.matchAll(/current_frame=(\w+)/gu)].map((match) => match[1]);
    const interlaced = decisions.filter((kind) => kind === "tff" || kind === "bff").length;
    const decided = interlaced + decisions.filter((kind) => kind === "progressive").length;

    return decided === 0 ? Number.NaN : interlaced / decided;
  },
  Effect.scoped,
  Effect.orDie,
);

/** Rows of a frame: all of them, or one field's. */
type Rows = "all" | "top" | "bottom";

/** The rows from `ROWS.from` to `ROWS.to` of each of `file`'s frames, in gray, one after another. */
const boxRows = Effect.fn("Deinterlace.boxRows")(function* (file: string) {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const gray = yield* fs.makeTempFileScoped({ suffix: ".gray" });

  yield* tools.ffmpeg([
    ...QUIET,
    "-i",
    file,
    "-map",
    "0:v:0",
    "-vf",
    `crop=${String(WIDTH)}:${String(ROWS.to - ROWS.from)}:0:${String(ROWS.from)}`,
    // Each decoded frame once: ffmpeg 7.1's constant-rate output repeats the last.
    "-fps_mode",
    "passthrough",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "gray",
    gray,
  ]);

  return yield* fs.readFile(gray);
}, Effect.scoped);

/**
 * Where the box's middle is, column-wise, in each frame of `pixels` (`boxRows`), read from `rows`.
 * `ROWS.from` is even, so the first row is the top field's.
 */
const positionsIn = (pixels: Uint8Array, rows: Rows): ReadonlyArray<number> => {
  const height = ROWS.to - ROWS.from;
  const size = WIDTH * height;
  const step = rows === "all" ? 1 : 2;
  const from = rows === "bottom" ? 1 : 0;

  return Array.from({ length: Math.floor(pixels.length / size) }, (_, index) => {
    let sum = 0;
    let count = 0;

    for (let row = from; row < height; row += step) {
      for (let column = 0; column < WIDTH; column += 1) {
        if ((pixels[index * size + row * WIDTH + column] ?? 0) > 128) {
          sum += column;
          count += 1;
        }
      }
    }

    return count === 0 ? Number.NaN : sum / count;
  });
};

/** The filters that make each reference `psnrAgainst` compares a file with out of its source. */
interface References {
  readonly plain: string;
  readonly deinterlaced: string;
}

/**
 * The PSNR of `file`'s first `frames` frames against `source`'s, put through each of `references`
 * first, in decibels: the median frame's, of those ffmpeg's `psnr` reports, so the few frames a
 * repeated picture lands a tick off, as rounding its time to the output's rate can, don't decide it.
 */
const psnrAgainst = Effect.fn("Deinterlace.psnrAgainst")(
  function* (file: string, source: string, frames: number, references: References) {
    const tools = yield* MediaTools.Service;
    const fs = yield* FileSystem.FileSystem;
    const plainLog = yield* fs.makeTempFileScoped({ suffix: ".txt" });
    const deinterlacedLog = yield* fs.makeTempFileScoped({ suffix: ".txt" });
    const measured = ["-frames:v", String(frames), "-f", "null", "-"];

    yield* tools.ffmpeg([
      ...QUIET,
      "-i",
      file,
      "-i",
      source,
      "-filter_complex",
      [
        "[0:v:0]split[a][b]",
        "[1:v:0]split[c][d]",
        `[c]${references.plain}[plain]`,
        `[d]${references.deinterlaced}[deinterlaced]`,
        `[a][plain]psnr=stats_file=${plainLog}[x]`,
        `[b][deinterlaced]psnr=stats_file=${deinterlacedLog}[y]`,
      ].join(";"),
      "-map",
      "[x]",
      ...measured,
      "-map",
      "[y]",
      ...measured,
    ]);

    // One graph can log a frame more for one output than for the other, so each reads its first.
    const medianIn = (stats: string): number => {
      const errors = [...stats.matchAll(/mse_avg:([\d.]+)/gu)]
        .slice(0, frames)
        .map((match) => Number(match[1]));

      const median = errors.toSorted((a, b) => a - b)[Math.floor(errors.length / 2)] ?? Number.NaN;

      return median === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / median);
    };

    return {
      plain: medianIn(yield* fs.readFileString(plainLog)),
      deinterlaced: medianIn(yield* fs.readFileString(deinterlacedLog)),
    };
  },
  Effect.scoped,
  Effect.orDie,
);

/**
 * Plays `fixture` on `path` and checks what it serves: the summary names the deinterlace stage on
 * that path, or on the CPU where Quick Sync refuses the pictures; every segment opens on a keyframe
 * at its planned start; the frames run at the stream's rate for its whole length; and, for woven
 * fields, `idet` finds no combing left where it finds it in the source, and each frame shows the box where the source's first field
 * puts it (the other field's place, 8 pixels on, is a wrong field order); for whole pictures, the
 * frames pass through untouched. After a seek, sound and picture start within a frame.
 */
const plays = Effect.fn("Deinterlace.plays")(function* (
  fixture: Fixture,
  path: "cpu" | "qsv" | "vaapi" | "nvenc",
) {
  const server = yield* MediaTestServer.Service;
  const { fileId, source }: { fileId: MediaFileId; source: string } = yield* added(fixture);
  const token = signTestToken({ fid: fileId, sid: `deinterlace-${path}-${fixture.key}` });
  const local = (url: string) => url.replace(/^https?:\/\/[^/]+/u, server.baseUrl);
  const at = `${fixture.name} on ${path}`;

  const negotiated = yield* decodeNegotiation(
    yield* posted(`${server.baseUrl}/api/playback/negotiate`, {
      token,
      capabilities: fixture.client,
    }),
  ).pipe(Effect.orDie);

  const deinterlacer = path === "qsv" && fixture.repeatsFields === true ? "cpu" : path;

  assert.strictEqual(negotiated.video.codec, fixture.codec, at);
  assert.deepInclude(
    negotiated.transcode?.stages.find((stage) => stage.op === "deinterlace"),
    { domain: deinterlacer, impl: `deinterlace.${deinterlacer}` },
    at,
  );

  if (path === "nvenc") {
    assert.strictEqual(
      negotiated.transcode?.stages.at(-1)?.impl,
      `encode.nvenc.${fixture.codec}`,
      at,
    );
  }

  const { init, segments, end } = yield* segmentsOf(local(negotiated.url));
  const initBytes = yield* fetched(init);
  const bodies: Array<Uint8Array> = [];

  assert.approximately(end, SECONDS, FRAME, `${at}: the playlist's length`);

  if (path === "nvenc") assert.isAbove(segments.length, 1, `${at}: a forced cut after frame zero`);

  for (const segment of segments) {
    const served = yield* fetched(segment.url);

    assert.strictEqual(served.status, 200, `${at}: the segment at ${segment.start.toFixed(3)} s`);
    bodies.push(served.body);

    const [first] = yield* packetsOf(yield* joined([initBytes.body, served.body]), "v");
    const opening = `${at}: the segment at ${segment.start.toFixed(3)} s`;

    assert.isDefined(first, opening);
    assert.isTrue(first.flags.startsWith("K"), `${opening} opens on a keyframe`);
    assert.approximately(first.pts_time, segment.start, FRAME / 2, `${opening} starts there`);

    if (path === "nvenc") {
      const start = first.pos - initBytes.body.length;
      const sample = Buffer.from(served.body.subarray(start, start + first.size));

      assert.isTrue(hasIdr(sample, fixture.codec), `${opening} opens on an IDR picture`);
    }
  }

  const whole = yield* joined([initBytes.body, ...bodies]);

  const times = (yield* packetsOf(whole, "v"))
    .map((packet) => packet.pts_time)
    .toSorted((a, b) => a - b);

  assert.lengthOf(
    times,
    Math.round(SECONDS * fixture.rate),
    `${at}: one frame for each the stream shows`,
  );
  assert.approximately(
    (times.at(-1) ?? 0) + 1 / fixture.rate,
    SECONDS,
    FRAME / 2,
    `${at}: where the frames end`,
  );

  for (const [index, time] of times.entries()) {
    assert.approximately(
      time,
      index / fixture.rate,
      FRAME / 4,
      `${at}: frame ${String(index)} at the stream's rate`,
    );
  }

  if (fixture.frames === "woven") {
    assert.isAbove(yield* interlacedShare(source), 0.9, `${at}: idet finds the source combed`);
    assert.isAtMost(
      yield* interlacedShare(whole),
      0.15,
      `${at}: idet finds the output progressive`,
    );

    const sourceRows = yield* boxRows(source);
    const shown = positionsIn(yield* boxRows(whole), "all");
    const first = positionsIn(sourceRows, fixture.first);
    const second = positionsIn(sourceRows, fixture.first === "top" ? "bottom" : "top");

    assert.lengthOf(shown, first.length, at);

    for (const [index, position] of shown.entries()) {
      const expected = first[index] ?? Number.NaN;

      // Where the box starts its run again, a frame's fields are far apart and no order shows.
      if (Math.abs((second[index] ?? Number.NaN) - expected) <= BOX.step) {
        assert.approximately(
          position,
          expected,
          2,
          `${at}: the box in frame ${String(index)} where its first field puts it`,
        );
      }
    }
  } else {
    // Deinterlacing a whole picture costs it detail wherever it moves; the encode costs every
    // picture some. Passed through, the frames are nearer the source, shown at the stream's rate
    // as the output shows it, than its deinterlaced copy.
    const shown = `fps=${String(fixture.rate)}`;

    const psnr = yield* psnrAgainst(whole, source, 50, {
      plain: shown,
      deinterlaced: `${shown},bwdif=mode=send_frame:deint=all`,
    });

    assert.isAbove(
      psnr.plain,
      psnr.deinterlaced + 3,
      `${at}: frames flagged progressive pass through, not deinterlaced`,
    );
  }

  if (fixture.audio) {
    const position = 4.5;

    const sought = yield* decodeSeek(
      yield* posted(`${server.baseUrl}/api/playback/seek`, {
        token,
        streamId: negotiated.streamId ?? "",
        positionSeconds: position,
      }),
    ).pipe(Effect.orDie);

    const after = yield* segmentsOf(local(sought.playlistUrl));
    const holding = after.segments.findLast((segment) => segment.start <= position + FRAME / 2);

    assert.isDefined(holding, `${at}: a segment holds the seek`);

    const served = yield* fetched(holding.url);
    const file = yield* joined([(yield* fetched(after.init)).body, served.body]);
    const pictures = yield* packetsOf(file, "v");
    const picture = Math.min(...pictures.map((packet) => packet.pts_time));
    const decoded = Math.min(...pictures.map((packet) => packet.dts_time));
    const sound = Math.min(...(yield* packetsOf(file, "a")).map((packet) => packet.pts_time));

    const [opening] = pictures;

    assert.isDefined(opening, `${at}: after a seek, a picture`);
    assert.isTrue(opening.flags.startsWith("K"), `${at}: after a seek, a keyframe first`);
    assert.approximately(picture, holding.start, FRAME / 2, `${at}: after a seek, where it starts`);
    // As the grid's `audio-start` reads it: the muxer cuts the sound where the first picture is
    // decoded, which an encoder that reorders pictures does before it is shown.
    assert.isAtMost(
      sound,
      picture + AUDIO_FRAME,
      `${at}: after a seek, sound starts by the picture`,
    );
    assert.isAtLeast(
      sound,
      decoded - AUDIO_FRAME,
      `${at}: after a seek, sound starts in its segment`,
    );
  }

  yield* posted(`${server.baseUrl}/api/playback/stop`, {
    token,
    streamId: negotiated.streamId ?? "",
  });
}, Effect.scoped);

describe.skipIf(!hasFfmpeg)("deinterlacing", () => {
  layer(MediaTestServer.layer(TOOLS), { excludeTestServices: true, timeout: "180 seconds" })(
    (it) => {
      for (const fixture of FIXTURES) {
        it.effect(
          `plays ${fixture.name} deinterlaced on the CPU`,
          () => plays(fixture, "cpu"),
          120_000,
        );
      }
    },
  );

  for (const [path, enabled] of [
    ["qsv", hasQsv],
    ["vaapi", hasVaapi],
    ["nvenc", testRtx3090],
  ] as const) {
    describe.runIf(enabled)(path, () => {
      layer(
        MediaTestServer.layer({
          ...TOOLS,
          HARDWARE_ACCELERATION: path,
          QSV_DEVICE: process.env["QSV_DEVICE"] ?? "/dev/dri/renderD128",
          VAAPI_DEVICE: process.env["VAAPI_DEVICE"] ?? "/dev/dri/renderD128",
          CUDA_DEVICE: process.env["CUDA_DEVICE"] ?? "0",
        }),
        { excludeTestServices: true, timeout: "180 seconds" },
      )((it) => {
        for (const fixture of FIXTURES) {
          it.effect(
            `plays ${fixture.name} deinterlaced on ${path}`,
            () => plays(fixture, path),
            120_000,
          );
        }
      });
    });
  }
});
