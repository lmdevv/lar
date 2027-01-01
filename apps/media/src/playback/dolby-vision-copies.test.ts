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
  dv82: { name: "dv82", base: "sdr", profile: 8, compatibility: 2 },
  dv84: { name: "dv84", base: "hlg", profile: 8, compatibility: 4 },
  dv5: { name: "dv5", base: "ipt", profile: 5, compatibility: 0 },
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

/** The raw HEVC fixtures share, before any RPU, by the base layer and shape it is coded in. */
const encodes = new Map<string, Uint8Array>();

/** The raw HEVC `key` names, encoded into `raw` as `args` say unless a fixture has made it. */
const encodedOnce = Effect.fn("DolbyVisionCopies.encodedOnce")(function* (
  key: string,
  args: ReadonlyArray<string>,
  raw: string,
) {
  const known = encodes.get(key);

  if (known !== undefined) return known;
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;

  yield* tools.ffmpeg([...QUIET, ...args, "-f", "hevc", raw]);
  const bytes = yield* fs.readFile(raw);

  encodes.set(key, bytes);

  return bytes;
});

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
      const bytes = yield* encodedOnce(
        `${fixture.base}-rpu`,
        [...pattern, ...hevc, "-x265-params", `${base.params}:bframes=0`],
        raw,
      );

      yield* fs.writeFile(raw, withRpus(bytes));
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
  base: "hdr10" | "ipt",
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

    const pictures = yield* encodedOnce(
      `${base}-trim`,
      [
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
      ],
      raw,
    );

    yield* fs.writeFile(raw, rpus === undefined ? pictures : withRpus(pictures));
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

/** How each file of `fixture` reaches the iPhone and the HDR browser once scanned. */
const ladder = Effect.fn("DolbyVisionCopies.ladder")(function* (fixture: Fixture) {
  const files = yield* added(fixture);

  return yield* Effect.all(
    {
      "iphone mp4": delivered(files.mp4, iphone, `${fixture.name}-iphone-mp4`),
      "iphone mkv": delivered(files.mkv, iphone, `${fixture.name}-iphone-mkv`),
      "hdr browser mp4": delivered(files.mp4, hdrBrowser, `${fixture.name}-hdr-mp4`),
      "hdr browser mkv": delivered(files.mkv, hdrBrowser, `${fixture.name}-hdr-mkv`),
    },
    { concurrency: 4 },
  );
});

const refused = "refused dolby-vision-not-convertible";

describe.skipIf(!hasFfmpeg)("Dolby Vision as each client receives it", () => {
  layer(MediaTestServer.layer(TOOLS), { excludeTestServices: true, timeout: "180 seconds" })(
    (it) => {
      it.effect(
        "copies profile 8 without an RPU as its base layer alone, never as stored, and says the base's range",
        () =>
          Effect.gen(function* () {
            for (const [fixture, base] of [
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
        "copies profile 7 as its HDR10 base layer alone, its RPUs removed, and profile 5 in its own sample entry for Dolby Vision alone",
        () =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* ladder(FIXTURES.dv7Rpu), {
              "iphone mp4": "remux says hdr10, sends hvc1 smpte2084",
              "iphone mkv": "remux says hdr10, sends hvc1 smpte2084",
              "hdr browser mp4": "remux says hdr10, sends hvc1 smpte2084",
              "hdr browser mkv": "remux says hdr10, sends hvc1 smpte2084",
            });
            assert.deepStrictEqual(yield* ladder(FIXTURES.dv5Rpu), {
              "iphone mp4": "direct",
              "iphone mkv": "remux says dolby-vision, sends dvh1+dvcC untagged with RPUs",
              "hdr browser mp4": refused,
              "hdr browser mkv": refused,
            });
          }),
        150_000,
      );

      it.effect(
        "encodes a key-frame trim of Dolby Vision, whose edit list hides the pictures before its cut, for every client a copy would reach",
        () =>
          Effect.gen(function* () {
            const file = yield* addedTrimmed("trim-dv81", "hdr10", {
              record: { profile: 8, compatibility: 1 },
            });

            // A copy would show those pictures, which the trim keeps for decoding alone.
            const encoded = "transcode-software says sdr, sends  bt709";

            assert.strictEqual(
              yield* delivered(file, hlsOnly(["hdr10"]), "trim-dv81-range"),
              encoded,
            );
            assert.strictEqual(
              yield* delivered(file, hlsOnly(["hdr10", "hlg", "dolby-vision"]), "trim-dv81-iphone"),
              encoded,
            );
          }),
        150_000,
      );

      it.effect(
        "plays and copies RPUs with no configuration record as main does the range their pictures state",
        () =>
          Effect.gen(function* () {
            const iphoneHls = hlsOnly(["hdr10", "hlg", "dolby-vision"]);
            const pq = (yield* added(FIXTURES.dv81Plain)).mp4;
            const ipt = (yield* added(FIXTURES.dv5Plain)).mp4;
            const trimmedIpt = yield* addedTrimmed("trim-dv5-plain", "ipt", {});

            // The trim is encoded wherever a copy would reach: its edit list hides the pictures
            // before its cut, which a copy would show.
            assert.deepStrictEqual(
              {
                "pq over hls": yield* delivered(pq, iphoneHls, "dv81-plain-hls"),
                "pq for hlg only": yield* delivered(pq, hlsOnly(["hlg"]), "dv81-plain-hlg"),
                "ipt over hls": yield* delivered(ipt, iphoneHls, "dv5-plain-hls"),
                "ipt for an sdr browser": yield* delivered(ipt, sdrBrowser, "dv5-plain-sdr"),
                "trimmed ipt over hls": yield* delivered(trimmedIpt, iphoneHls, "trim-dv5-plain"),
              },
              {
                "pq over hls": "remux says hdr10, sends hvc1 smpte2084 with RPUs",
                "pq for hlg only": "transcode-software says sdr, sends  bt709",
                "ipt over hls": "remux says sdr, sends hvc1 untagged with RPUs",
                "ipt for an sdr browser": "transcode-software says sdr, sends  untagged",
                "trimmed ipt over hls": "transcode-software says sdr, sends  untagged",
              },
            );
          }),
        150_000,
      );

      it.effect(
        "refuses profile 5 without an RPU everywhere",
        () =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* ladder(FIXTURES.dv5), {
              "iphone mp4": refused,
              "iphone mkv": refused,
              "hdr browser mp4": refused,
              "hdr browser mkv": refused,
            });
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
