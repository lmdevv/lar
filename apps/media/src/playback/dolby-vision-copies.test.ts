import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path, Schema, Struct } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { LibraryId, type MediaFileId } from "@lar-media/contracts/ids";
import { type ClientCapabilities, NegotiateResponse } from "@lar-media/contracts/media-playback";

import * as LibraryScanner from "../library/library-scanner.ts";
import * as LibrarySink from "../library/library-sink.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import { PROBE_REVISION } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { storedOf } from "../testing/memory-scanner.ts";
import { withRpus } from "../testing/dolby-vision-rpu.ts";
import { dolbyVisionBox, withSampleEntryBox } from "../testing/mp4-boxes.ts";
import { signTestToken } from "../testing/test-tokens.ts";

const hasFfmpeg = await ffmpegAvailable();

const TOOLS = {
  FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
  FFPROBE_PATH: process.env["FFPROBE_PATH"] ?? "ffprobe",
};

const SOURCES = LibraryId.make("dolby-vision");

const QUIET = ["-hide_banner", "-nostdin", "-v", "error", "-y"];

/** The base layers the fixtures are coded in: their transfer and libx265's options. */
const BASES = {
  hdr10: { transfer: "smpte2084", params: "log-level=error:hdr10=1" },
  hlg: { transfer: "arib-std-b67", params: "log-level=error" },
  sdr: { transfer: "bt709", params: "log-level=error" },
  ipt: { transfer: undefined, params: "log-level=error" },
} as const;

/**
 * A Dolby Vision fixture: a second of HEVC Main 10 in `base`'s colour, in MP4 with the configuration
 * record of `profile`, `compatibility` (`dolbyVisionBox`) and in Matroska copied from it, which no
 * client plays as stored. With `rpu`, every picture carries an RPU (`withRpus`); without, a profile
 * 8 fixture is its base layer alone. With `unrecorded`, neither file holds the record, as a plain
 * `-c copy` leaves them.
 */
interface Fixture {
  readonly name: string;
  readonly base: keyof typeof BASES;
  readonly profile: number;
  readonly compatibility: number;
  readonly rpu?: true;
  readonly unrecorded?: true;
}

const FIXTURES = {
  dv7: { name: "dv7", base: "hdr10", profile: 7, compatibility: 6 },
  dv81: { name: "dv81", base: "hdr10", profile: 8, compatibility: 1 },
  dv82: { name: "dv82", base: "sdr", profile: 8, compatibility: 2 },
  dv84: { name: "dv84", base: "hlg", profile: 8, compatibility: 4 },
  dv5: { name: "dv5", base: "ipt", profile: 5, compatibility: 0 },
  dv5Hdr10: { name: "dv5-claims-hdr10", base: "ipt", profile: 5, compatibility: 1 },
  dv8BluRay: { name: "dv8-blu-ray-id", base: "hdr10", profile: 8, compatibility: 6 },
  hlgClaimsHdr10: { name: "dv84-claims-hdr10", base: "hlg", profile: 8, compatibility: 1 },
  pqClaimsSdr: { name: "dv81-claims-sdr", base: "hdr10", profile: 8, compatibility: 2 },
  iptClaims81: { name: "dv5-claims-81", base: "ipt", profile: 8, compatibility: 1 },
  dv81Rpu: { name: "dv81-rpu", base: "hdr10", profile: 8, compatibility: 1, rpu: true },
  dv7Rpu: { name: "dv7-rpu", base: "hdr10", profile: 7, compatibility: 6, rpu: true },
  dv5Rpu: { name: "dv5-rpu", base: "ipt", profile: 5, compatibility: 0, rpu: true },
  dv81Plain: {
    name: "dv81-plain",
    base: "hdr10",
    profile: 8,
    compatibility: 1,
    rpu: true,
    unrecorded: true,
  },
  dv84Plain: {
    name: "dv84-plain",
    base: "hlg",
    profile: 8,
    compatibility: 4,
    rpu: true,
    unrecorded: true,
  },
  dv5Plain: {
    name: "dv5-plain",
    base: "ipt",
    profile: 5,
    compatibility: 0,
    rpu: true,
    unrecorded: true,
  },
} as const satisfies Record<string, Fixture>;

/** An iPhone, as its app declares it: HEVC with HDR10, HLG, and Dolby Vision, MP4 and HLS. */
const iphone: ClientCapabilities = {
  containers: ["mp4", "mov"],
  videoCodecs: [
    { codec: "h264", maxLevel: 52, maxBitDepth: 8 },
    {
      codec: "hevc",
      profiles: ["Main", "Main 10"],
      maxBitDepth: 10,
      dynamicRanges: ["hdr10", "hlg", "dolby-vision"],
    },
  ],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: false,
};

/** A client that takes HLS alone, so an MP4 reaches it copied, never as stored: HEVC in `ranges`. */
const hlsOnly = (
  ranges: NonNullable<ClientCapabilities["videoCodecs"][number]["dynamicRanges"]>,
): ClientCapabilities => ({
  containers: [],
  videoCodecs: [
    { codec: "h264", maxBitDepth: 8 },
    { codec: "hevc", profiles: ["Main", "Main 10"], maxBitDepth: 10, dynamicRanges: ranges },
  ],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: false,
});

/** A browser on an HDR display: HEVC with HDR10 and HLG, no Dolby Vision. */
const hdrBrowser: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [
    { codec: "h264", maxBitDepth: 8 },
    { codec: "hevc", maxBitDepth: 10, dynamicRanges: ["hdr10", "hlg"] },
  ],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

/** A browser on an SDR display: H.264 alone. */
const sdrBrowser: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

/** Writes `fixture` in MP4 and Matroska in the sources library, once, and scans it. */
const added = Effect.fn("DolbyVisionCopies.added")(function* (fixture: Fixture) {
  const workspace = yield* FixtureWorkspace.Service;
  const tools = yield* MediaTools.Service;
  const scanner = yield* LibraryScanner.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(workspace.root, "dolby-vision");
  const mp4 = path.join(root, `${fixture.name}.mp4`);
  const base = BASES[fixture.base];

  if (!(yield* fs.exists(mp4))) {
    yield* fs.makeDirectory(root, { recursive: true });
    const plain = path.join(root, `${fixture.name}.plain.mp4`);
    const raw = path.join(root, `${fixture.name}.hevc`);

    const pattern = ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=24:duration=1"];

    const hevc = [
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-vf",
      [
        ...(base.transfer === undefined
          ? []
          : [`setparams=color_primaries=bt2020:color_trc=${base.transfer}:colorspace=bt2020nc`]),
        "format=yuv420p10le",
      ].join(","),
    ];

    const sound = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1"];

    if (fixture.rpu === true) {
      // Raw HEVC without B-frames, so its pictures keep their order and times once muxed, each
      // with an RPU after it.
      yield* tools.ffmpeg([
        ...QUIET,
        ...pattern,
        ...hevc,
        "-x265-params",
        `${base.params}:bframes=0`,
        "-f",
        "hevc",
        raw,
      ]);
      yield* fs.writeFile(raw, withRpus(yield* fs.readFile(raw)));
      yield* tools.ffmpeg([
        ...QUIET,
        "-framerate",
        "24",
        "-f",
        "hevc",
        "-i",
        raw,
        ...sound,
        "-c:v",
        "copy",
        "-tag:v",
        "hvc1",
        "-c:a",
        "aac",
        "-shortest",
        plain,
      ]);
      yield* fs.remove(raw);
    } else {
      yield* tools.ffmpeg([
        ...QUIET,
        ...pattern,
        ...sound,
        ...hevc,
        "-x265-params",
        base.params,
        "-tag:v",
        "hvc1",
        "-c:a",
        "aac",
        plain,
      ]);
    }

    // Matroska takes the stream from an MP4 whose entry is still `hvc1`, which it accepts; profile
    // 5's MP4 then names its entry `dvh1`, as its files do.
    const recorded = path.join(root, `${fixture.name}.recorded.mp4`);

    const record =
      fixture.unrecorded === true
        ? new Uint8Array()
        : dolbyVisionBox(fixture.profile, 6, fixture.compatibility);

    const bytes = yield* fs.readFile(plain);

    yield* fs.writeFile(recorded, withSampleEntryBox(bytes, record));
    yield* tools.ffmpeg([
      ...QUIET,
      "-i",
      recorded,
      "-map",
      "0",
      "-c",
      "copy",
      "-strict",
      "unofficial",
      path.join(root, `${fixture.name}.mkv`),
    ]);
    yield* fs.writeFile(
      mp4,
      withSampleEntryBox(bytes, record, fixture.profile === 5 ? "dvh1" : undefined),
    );
    yield* fs.remove(plain);
    yield* fs.remove(recorded);
  }

  yield* scanner.scan({ libraryId: SOURCES, root, mode: "incremental" });

  return {
    mp4: MemoryLibrary.fileIdOf(SOURCES, `${fixture.name}.mp4`),
    mkv: MemoryLibrary.fileIdOf(SOURCES, `${fixture.name}.mkv`),
  };
}, Effect.orDie);

/**
 * Writes `name.mp4` in the sources library, once, and scans it: six seconds of HEVC Main 10 in
 * `base`'s colour with a key frame every two, and no sound, trimmed with `-ss 2.5 -c copy`, which
 * keeps the half second from the key frame before as packets the edit list discards; with `rpus`,
 * every picture carries an RPU, and the MP4 holds `rpus.record` where given (a plain copy holds
 * none) and names its entry `dvh1` over IPT, as profile 5's files do.
 */
const addedTrimmed = Effect.fn("DolbyVisionCopies.addedTrimmed")(function* (
  name: string,
  base: "hdr10" | "hlg" | "ipt",
  rpus?: { readonly record?: { readonly profile: number; readonly compatibility: number } },
) {
  const workspace = yield* FixtureWorkspace.Service;
  const tools = yield* MediaTools.Service;
  const scanner = yield* LibraryScanner.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(workspace.root, "dolby-vision");
  const file = path.join(root, `${name}.mp4`);
  const raw = path.join(root, `${name}.hevc`);
  const plain = path.join(root, `${name}.plain.mp4`);
  const trimmed = path.join(root, `${name}.trimmed.mp4`);
  const transfer = BASES[base].transfer;

  if (!(yield* fs.exists(file))) {
    yield* fs.makeDirectory(root, { recursive: true });
    yield* tools.ffmpeg([
      ...QUIET,
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=24:duration=6",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-vf",
      [
        ...(transfer === undefined
          ? []
          : [`setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc`]),
        "format=yuv420p10le",
      ].join(","),
      "-x265-params",
      `${BASES[base].params}:keyint=48:min-keyint=48:scenecut=0`,
      "-f",
      "hevc",
      raw,
    ]);

    if (rpus !== undefined) yield* fs.writeFile(raw, withRpus(yield* fs.readFile(raw)));
    yield* tools.ffmpeg([
      ...QUIET,
      "-framerate",
      "24",
      "-f",
      "hevc",
      "-i",
      raw,
      "-c",
      "copy",
      "-tag:v",
      "hvc1",
      plain,
    ]);
    yield* tools.ffmpeg([...QUIET, "-ss", "2.5", "-i", plain, "-c", "copy", trimmed]);

    const bytes = yield* fs.readFile(trimmed);
    const record = rpus?.record;

    yield* fs.writeFile(
      file,
      rpus === undefined
        ? bytes
        : withSampleEntryBox(
            bytes,
            record === undefined
              ? new Uint8Array()
              : dolbyVisionBox(record.profile, 6, record.compatibility),
            base === "ipt" ? "dvh1" : undefined,
          ),
    );

    for (const leftover of [raw, plain, trimmed]) yield* fs.remove(leftover);
  }

  yield* scanner.scan({ libraryId: SOURCES, root, mode: "incremental" });

  return MemoryLibrary.fileIdOf(SOURCES, `${name}.mp4`);
}, Effect.orDie);

const Refusal = Schema.Struct({ reason: Schema.optionalKey(Schema.String) });

const decodeNegotiation = Schema.decodeUnknownEffect(Schema.toCodecJson(NegotiateResponse));

const fetched = (url: string) =>
  HttpClient.get(url).pipe(
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.map((body) => new Uint8Array(body)),
    Effect.orDie,
  );

/** The body of `url`, or none when the server does not answer it with one, as for a failed stream. */
const servedPart = (url: string) =>
  HttpClient.get(url).pipe(
    Effect.flatMap((response) =>
      response.status === 200
        ? Effect.map(response.arrayBuffer, (body) => Option.some(new Uint8Array(body)))
        : Effect.succeed(Option.none<Uint8Array>()),
    ),
    Effect.orDie,
  );

/** The boxes of a served init segment that say what it is: its sample entry and Dolby Vision record. */
const BOXES = ["hvc1", "hev1", "dvh1", "dvcC", "dvvC"] as const;

const Probed = Schema.fromJsonString(
  Schema.Struct({
    streams: Schema.Array(Schema.Struct({ color_transfer: Schema.optionalKey(Schema.String) })),
    frames: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          side_data_list: Schema.optionalKey(
            Schema.Array(Schema.Struct({ side_data_type: Schema.optionalKey(Schema.String) })),
          ),
        }),
      ),
    ),
  }),
);

/**
 * What `file` gets for `client`: its mode, or the refusal's reason; for a stream, the dynamic range
 * the answer says it delivers, and the served init segment's boxes and the transfer its first
 * fragment states.
 */
const delivered = Effect.fn("DolbyVisionCopies.delivered")(function* (
  file: MediaFileId,
  client: ClientCapabilities,
  name: string,
) {
  const server = yield* MediaTestServer.Service;
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const token = signTestToken({ fid: file, sid: name });
  const local = (url: string) => url.replace(/^https?:\/\/[^/]+/u, server.baseUrl);

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ token, capabilities: client }),
    ),
  ).pipe(Effect.orDie);

  const body = yield* response.json.pipe(Effect.orDie);

  if (response.status !== 200) {
    const reason = (yield* Schema.decodeUnknownEffect(Refusal)(body).pipe(Effect.orDie)).reason;

    return `refused ${reason ?? `${String(response.status)} ${JSON.stringify(body)}`}`;
  }

  const answer = yield* decodeNegotiation(body).pipe(Effect.orDie);

  if (answer.mode === "direct") return "direct";
  const playlist = new URL(local(answer.url));
  const text = new TextDecoder().decode(yield* fetched(playlist.href));

  const first = text.split("\n").find((line) => line !== "" && !line.startsWith("#")) ?? "";

  const parts = Option.all([
    yield* servedPart(new URL(/#EXT-X-MAP:URI="([^"]+)"/u.exec(text)?.[1] ?? "", playlist).href),
    yield* servedPart(new URL(first, playlist).href),
  ]);

  // Each answer holds a stream slot until it is stopped.
  yield* HttpClient.execute(
    HttpClientRequest.post(`${server.baseUrl}/api/playback/stop`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ token, streamId: answer.streamId }),
    ),
  ).pipe(Effect.orDie);

  if (Option.isNone(parts)) return `${answer.mode} says ${answer.video.dynamicRange}, fails`;
  const [init, fragment] = parts.value;
  const served = yield* fs.makeTempFileScoped({ suffix: ".mp4" });

  yield* fs.writeFile(served, Buffer.concat([init, fragment]));

  const probed = yield* tools
    .ffprobe([
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-read_intervals",
      "%+#1",
      "-show_entries",
      "stream=color_transfer:frame_side_data=side_data_type",
      "-of",
      "json",
      served,
    ])
    .pipe(Effect.flatMap(Schema.decodeEffect(Probed)), Effect.orDie);

  const boxes = BOXES.filter((kind) => Buffer.from(init).includes(Buffer.from(kind)));

  const rpu = (probed.frames?.[0]?.side_data_list ?? []).some(
    (side) => side.side_data_type === "Dolby Vision RPU Data",
  );

  return `${answer.mode} says ${answer.video.dynamicRange}, sends ${boxes.join("+")} ${probed.streams[0]?.color_transfer ?? "untagged"}${rpu ? " with RPUs" : ""}`;
}, Effect.scoped);

/** How each file of `fixture`, as its stored probe says, reaches the iPhone and the HDR browser. */
const storedLadder = Effect.fn("DolbyVisionCopies.storedLadder")(function* (fixture: Fixture) {
  const files = {
    mp4: MemoryLibrary.fileIdOf(SOURCES, `${fixture.name}.mp4`),
    mkv: MemoryLibrary.fileIdOf(SOURCES, `${fixture.name}.mkv`),
  };

  return {
    "iphone mp4": yield* delivered(files.mp4, iphone, `${fixture.name}-iphone-mp4`),
    "iphone mkv": yield* delivered(files.mkv, iphone, `${fixture.name}-iphone-mkv`),
    "hdr browser mp4": yield* delivered(files.mp4, hdrBrowser, `${fixture.name}-hdr-mp4`),
    "hdr browser mkv": yield* delivered(files.mkv, hdrBrowser, `${fixture.name}-hdr-mkv`),
  };
});

/** What each client gets of a fixture's MP4 and Matroska files. */
type Ladder = Effect.Success<ReturnType<typeof storedLadder>>;

/** How each file of `fixture` reaches the iPhone and the HDR browser once scanned. */
const ladder = (fixture: Fixture) => Effect.andThen(added(fixture), storedLadder(fixture));

const refused = "refused dolby-vision-not-convertible";

/**
 * What main (65cf2620) serves each file of the profile 8.1, 7, and 5 fixtures with RPUs: this
 * ladder run on main's code over the same files. Main copies every Dolby Vision stream as stored,
 * its record dropped, maps it to SDR for any other client, and fails to start profile 5's.
 */
const MAIN_ANSWERS = {
  "dv81-rpu": {
    "iphone mp4": "direct",
    "iphone mkv": "remux says dolby-vision, sends hvc1 smpte2084 with RPUs",
    "hdr browser mp4": "transcode-software says sdr, sends  bt709",
    "hdr browser mkv": "transcode-software says sdr, sends  bt709",
  },
  "dv7-rpu": {
    "iphone mp4": "direct",
    "iphone mkv": "remux says dolby-vision, sends hvc1 smpte2084 with RPUs",
    "hdr browser mp4": "transcode-software says sdr, sends  bt709",
    "hdr browser mkv": "transcode-software says sdr, sends  bt709",
  },
  "dv5-rpu": {
    "iphone mp4": "direct",
    "iphone mkv": "remux says dolby-vision, sends hvc1 untagged with RPUs",
    "hdr browser mp4": "transcode-software says sdr, fails",
    "hdr browser mkv": "transcode-software says sdr, fails",
  },
};

/** What main's probe stored of a video stream, all a probe before colours were read holds. */
const MAIN_VIDEO_FIELDS = [
  "index",
  "codec",
  "profile",
  "level",
  "pixelFormat",
  "bitDepth",
  "width",
  "height",
  "frameRate",
  "dynamicRange",
  "fieldOrder",
] as const;

/**
 * Stores both files of `fixture` as main's probe stored them: its revision, and its video stream
 * without the colour, HDR metadata, Dolby Vision record, and RPU flag this version reads.
 */
const storedAsMainStored = Effect.fn("DolbyVisionCopies.storedAsMainStored")(function* (
  fixture: Fixture,
) {
  const workspace = yield* FixtureWorkspace.Service;
  const sink = yield* LibrarySink.Service;
  const path = yield* Path.Path;

  for (const container of ["mp4", "mkv"] as const) {
    const fresh = yield* storedOf(SOURCES, `${fixture.name}.${container}`);
    const video = fresh.probe.video;

    yield* sink.upsertBatch(
      { libraryId: SOURCES, root: path.join(workspace.root, "dolby-vision") },
      [
        Struct.assign(fresh, {
          probeRevision: PROBE_REVISION - 1,
          probe: Struct.assign(fresh.probe, {
            video: video === undefined ? undefined : Struct.pick(video, MAIN_VIDEO_FIELDS),
          }),
        }),
      ],
    );
  }
}, Effect.orDie);

describe.skipIf(!hasFfmpeg)("Dolby Vision as each client receives it", () => {
  layer(MediaTestServer.layer(TOOLS), { excludeTestServices: true, timeout: "180 seconds" })(
    (it) => {
      it.effect(
        "copies profile 8 without an RPU as its base layer alone, never as stored, and says the base's range",
        () =>
          Effect.gen(function* () {
            for (const [fixture, base] of [
              [FIXTURES.dv81, "hdr10, sends hvc1 smpte2084"],
              [FIXTURES.dv84, "hlg, sends hvc1 arib-std-b67"],
              [FIXTURES.dv82, "sdr, sends hvc1 bt709"],
            ] as const) {
              const copy = `remux says ${base}`;

              assert.deepStrictEqual(
                yield* ladder(fixture),
                {
                  "iphone mp4": copy,
                  "iphone mkv": copy,
                  "hdr browser mp4": copy,
                  "hdr browser mkv": copy,
                },
                fixture.name,
              );
            }
          }),
        150_000,
      );

      it.effect(
        "never plays profile 7 as stored, and copies it as its HDR10 base layer alone",
        () =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* ladder(FIXTURES.dv7), {
              "iphone mp4": "remux says hdr10, sends hvc1 smpte2084",
              "iphone mkv": "remux says hdr10, sends hvc1 smpte2084",
              "hdr browser mp4": "remux says hdr10, sends hvc1 smpte2084",
              "hdr browser mkv": "remux says hdr10, sends hvc1 smpte2084",
            });
          }),
        150_000,
      );

      it.effect(
        "plays profile 8 with RPUs as stored and copies it with its record and RPUs for Dolby Vision, and copies its base layer alone elsewhere",
        () =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* ladder(FIXTURES.dv81Rpu), {
              "iphone mp4": "direct",
              "iphone mkv": "remux says dolby-vision, sends hvc1+dvvC smpte2084 with RPUs",
              "hdr browser mp4": "remux says hdr10, sends hvc1 smpte2084",
              "hdr browser mkv": "remux says hdr10, sends hvc1 smpte2084",
            });
          }),
        150_000,
      );

      it.effect(
        "plays Dolby Vision 8.1, 7, and 5 from a probe stored before colours were read as main played them, and by this version's rules once a scan reads them again",
        () =>
          Effect.gen(function* () {
            const scanner = yield* LibraryScanner.Service;
            const workspace = yield* FixtureWorkspace.Service;
            const path = yield* Path.Path;

            const fixtures = [FIXTURES.dv81Rpu, FIXTURES.dv7Rpu, FIXTURES.dv5Rpu];
            const before: Record<string, Ladder> = {};
            const after: Record<string, Ladder> = {};

            for (const fixture of fixtures) {
              yield* added(fixture);
              yield* storedAsMainStored(fixture);
              before[fixture.name] = yield* storedLadder(fixture);
            }

            // The scan reads each file again, its probe being older than this reader.
            yield* scanner.scan({
              libraryId: SOURCES,
              root: path.join(workspace.root, "dolby-vision"),
              mode: "incremental",
            });

            for (const fixture of fixtures) after[fixture.name] = yield* storedLadder(fixture);

            assert.deepStrictEqual(before, MAIN_ANSWERS);
            assert.deepStrictEqual(after, {
              "dv81-rpu": {
                "iphone mp4": "direct",
                "iphone mkv": "remux says dolby-vision, sends hvc1+dvvC smpte2084 with RPUs",
                "hdr browser mp4": "remux says hdr10, sends hvc1 smpte2084",
                "hdr browser mkv": "remux says hdr10, sends hvc1 smpte2084",
              },
              "dv7-rpu": {
                "iphone mp4": "remux says hdr10, sends hvc1 smpte2084",
                "iphone mkv": "remux says hdr10, sends hvc1 smpte2084",
                "hdr browser mp4": "remux says hdr10, sends hvc1 smpte2084",
                "hdr browser mkv": "remux says hdr10, sends hvc1 smpte2084",
              },
              "dv5-rpu": {
                "iphone mp4": "direct",
                "iphone mkv": "remux says dolby-vision, sends dvh1+dvcC untagged with RPUs",
                "hdr browser mp4": refused,
                "hdr browser mkv": refused,
              },
            });
          }),
        240_000,
      );

      it.effect(
        "encodes a key-frame trim, whose edit list hides the pictures before its cut, for every client a copy would reach: HDR10, HLG, and Dolby Vision alike",
        () =>
          Effect.gen(function* () {
            const rangeOnly = (range: "hdr10" | "hlg") => hlsOnly([range]);
            const iphoneHls = hlsOnly(["hdr10", "hlg", "dolby-vision"]);
            const answers: Record<string, string> = {};

            for (const [name, base, record, client] of [
              ["trim-hdr10", "hdr10", undefined, rangeOnly("hdr10")],
              ["trim-hlg", "hlg", undefined, rangeOnly("hlg")],
              ["trim-dv81", "hdr10", { profile: 8, compatibility: 1 }, rangeOnly("hdr10")],
              ["trim-dv84", "hlg", { profile: 8, compatibility: 4 }, rangeOnly("hlg")],
            ] as const) {
              const file = yield* addedTrimmed(
                name,
                base,
                record === undefined ? undefined : { record },
              );

              answers[name] = yield* delivered(file, client, `${name}-range`);

              if (record !== undefined) {
                answers[`${name} iphone`] = yield* delivered(file, iphoneHls, `${name}-iphone`);
              }
            }

            // A copy would show those pictures, which the trim keeps for decoding alone.
            const encoded = "transcode-software says sdr, sends  bt709";

            assert.deepStrictEqual(answers, {
              "trim-hdr10": encoded,
              "trim-hlg": encoded,
              "trim-dv81": encoded,
              "trim-dv81 iphone": encoded,
              "trim-dv84": encoded,
              "trim-dv84 iphone": encoded,
            });
          }),
        150_000,
      );

      it.effect(
        "plays and copies RPUs with no configuration record as main does the range their pictures state",
        () =>
          Effect.gen(function* () {
            const clients = {
              iphone,
              "iphone over hls": hlsOnly(["hdr10", "hlg", "dolby-vision"]),
              "hdr10 only": hlsOnly(["hdr10"]),
              "hlg only": hlsOnly(["hlg"]),
              "sdr browser": sdrBrowser,
            };

            const files = {
              "dv81-plain": (yield* added(FIXTURES.dv81Plain)).mp4,
              "dv84-plain": (yield* added(FIXTURES.dv84Plain)).mp4,
              "dv5-plain": (yield* added(FIXTURES.dv5Plain)).mp4,
              "trim-dv5-plain": yield* addedTrimmed("trim-dv5-plain", "ipt", {}),
            };

            const answers: Record<string, Record<string, string>> = {};

            for (const [name, file] of Object.entries(files)) {
              const each: Record<string, string> = {};

              for (const [label, client] of Object.entries(clients)) {
                each[label] = yield* delivered(
                  file,
                  client,
                  `${name}-${label.replaceAll(" ", "-")}`,
                );
              }

              answers[name] = each;
            }

            const ipt = {
              iphone: "direct",
              "iphone over hls": "remux says sdr, sends hvc1 untagged with RPUs",
              "hdr10 only": "remux says sdr, sends hvc1 untagged with RPUs",
              "hlg only": "remux says sdr, sends hvc1 untagged with RPUs",
              "sdr browser": "transcode-software says sdr, sends  untagged",
            };

            // Main's answers: this ladder run on main's code (47fbb8ba) over the same files, but for
            // the trim, which is encoded wherever main copied it (and failed, `segment-not-cut`):
            // its edit list hides the pictures before its cut, which a copy would show.
            assert.deepStrictEqual(answers, {
              "dv81-plain": {
                iphone: "direct",
                "iphone over hls": "remux says hdr10, sends hvc1 smpte2084 with RPUs",
                "hdr10 only": "remux says hdr10, sends hvc1 smpte2084 with RPUs",
                "hlg only": "transcode-software says sdr, sends  bt709",
                "sdr browser": "transcode-software says sdr, sends  bt709",
              },
              "dv84-plain": {
                iphone: "direct",
                "iphone over hls": "remux says hlg, sends hvc1 arib-std-b67 with RPUs",
                "hdr10 only": "transcode-software says sdr, sends  bt709",
                "hlg only": "remux says hlg, sends hvc1 arib-std-b67 with RPUs",
                "sdr browser": "transcode-software says sdr, sends  bt709",
              },
              "dv5-plain": ipt,
              "trim-dv5-plain": {
                iphone: "direct",
                "iphone over hls": "transcode-software says sdr, sends  untagged",
                "hdr10 only": "transcode-software says sdr, sends  untagged",
                "hlg only": "transcode-software says sdr, sends  untagged",
                "sdr browser": "transcode-software says sdr, sends  untagged",
              },
            });
          }),
        240_000,
      );

      it.effect(
        "refuses profile 5 without an RPU, and a record the table names no base layer for, everywhere",
        () =>
          Effect.gen(function* () {
            for (const fixture of [FIXTURES.dv5, FIXTURES.dv5Hdr10, FIXTURES.dv8BluRay]) {
              assert.deepStrictEqual(
                yield* ladder(fixture),
                {
                  "iphone mp4": refused,
                  "iphone mkv": refused,
                  "hdr browser mp4": refused,
                  "hdr browser mkv": refused,
                },
                fixture.name,
              );
            }
          }),
        150_000,
      );

      it.effect(
        "does not believe a record whose base layer the pictures' transfer contradicts or does not state",
        () =>
          Effect.gen(function* () {
            // HLG pictures whose record says HDR10, PQ pictures whose record says SDR, and IPT that
            // states no transfer with a record that says HDR10: without an RPU none can be shown.
            for (const fixture of [
              FIXTURES.hlgClaimsHdr10,
              FIXTURES.pqClaimsSdr,
              FIXTURES.iptClaims81,
            ]) {
              assert.deepStrictEqual(
                yield* ladder(fixture),
                {
                  "iphone mp4": refused,
                  "iphone mkv": refused,
                  "hdr browser mp4": refused,
                  "hdr browser mkv": refused,
                },
                fixture.name,
              );
            }
          }),
        150_000,
      );
    },
  );
});

/**
 * The file system with every opening of a file named `slow-index…` held three seconds, past the
 * negotiation's two-second wait for its keyframes.
 */
const slowIndex = (fs: FileSystem.FileSystem): FileSystem.FileSystem =>
  FileSystem.FileSystem.of({
    ...fs,
    open: (path, options) =>
      path.includes("slow-index")
        ? Effect.sleep("3 seconds").pipe(Effect.andThen(fs.open(path, options)))
        : fs.open(path, options),
  });

describe.skipIf(!hasFfmpeg)("a copy whose keyframes are read past the negotiation's wait", () => {
  layer(MediaTestServer.layer(TOOLS, { fileSystem: slowIndex }), {
    excludeTestServices: true,
    timeout: "180 seconds",
  })((it) => {
    it.effect(
      "never copies a trim that hides pictures, waiting for its keyframes where no encode can stand in",
      () =>
        Effect.gen(function* () {
          // Profile 5 for a Dolby Vision client: a copy, or nothing, on the CPU.
          const file = yield* addedTrimmed("slow-index-dv5", "ipt", {
            record: { profile: 5, compatibility: 0 },
          });

          assert.strictEqual(
            yield* delivered(file, hlsOnly(["hdr10", "hlg", "dolby-vision"]), "slow-index-dv5"),
            "refused dolby-vision-not-convertible",
          );
        }),
      120_000,
    );
  });
});
