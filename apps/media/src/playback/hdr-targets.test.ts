import { assert, describe, expect, it } from "@effect/vitest";
import { ClientCapabilities } from "@lar-media/contracts/media-playback";
import { Result, Schema } from "effect";
import * as fc from "fast-check";

import { decideDownload, DownloadPlan } from "../downloads/download-plan.ts";
import type { AudioTrack, MediaProbe, VideoStream } from "../media/media-probe.ts";
import { verifiedFor } from "../testing/capability-snapshots.ts";
import { renderMultivariant } from "./hls-plan.ts";
import { variantOf } from "./hls-variant.ts";
import {
  AudioPlan,
  BurnRequest,
  decidePlayback,
  type DecisionOptions,
  outputTargets,
  PlaybackPlan,
  replan,
  VideoPlan,
} from "./playback-decision.ts";
import { hlsCommand } from "./transcode-command.ts";
import { kindOf } from "./source-colours.ts";
import { summaryOf } from "./transcode-diagnostics.ts";
import { encodeDomain } from "./video-pipeline.ts";
import { type CapabilityKey, type GpuDomain, ImplId, Op } from "./video-ops.ts";

const PQ_COLOUR: VideoStream["colour"] = {
  transfer: "smpte2084",
  primaries: "bt2020",
  matrix: "bt2020nc",
  range: "limited",
  mastering: { minLuminance: 0.005, maxLuminance: 1000 },
  contentLight: { maxCll: 1000, maxFall: 400 },
};

const HLG_COLOUR: VideoStream["colour"] = {
  transfer: "arib-std-b67",
  primaries: "bt2020",
  matrix: "bt2020nc",
  range: "limited",
};

const SDR_COLOUR: VideoStream["colour"] = {
  transfer: "bt709",
  primaries: "bt709",
  matrix: "bt709",
  range: "limited",
};

/** A 4K 24 fps HEVC Main 10 stream of `dynamicRange` in `colour`. */
const hevc = (
  dynamicRange: VideoStream["dynamicRange"],
  colour: VideoStream["colour"],
  extra: Partial<VideoStream> = {},
): VideoStream => ({
  index: 0,
  codec: "hevc",
  profile: "Main 10",
  level: 153,
  pixelFormat: "yuv420p10le",
  bitDepth: 10,
  width: 3840,
  height: 2160,
  frameRate: 24,
  dynamicRange,
  fieldOrder: "progressive",
  colour,
  ...extra,
});

/** Each kind of source the table decides for that a re-encode may keep or map, by its kind. */
const SOURCES = {
  hdr10: hevc("hdr10", PQ_COLOUR),
  hdr10plus: hevc("hdr10", PQ_COLOUR, { hdr10Plus: true }),
  hlg: hevc("hlg", HLG_COLOUR),
  "dolby-vision-5": hevc(
    "dolby-vision",
    {},
    {
      dolbyVision: { profile: 5, level: 6, compatibility: 0 },
      dolbyVisionRpu: true,
    },
  ),
  "dolby-vision-7": hevc("dolby-vision", PQ_COLOUR, {
    dolbyVision: { profile: 7, level: 6, compatibility: 6 },
  }),
  "dolby-vision-8.1": hevc("dolby-vision", PQ_COLOUR, {
    dolbyVision: { profile: 8, level: 6, compatibility: 1 },
  }),
  "dolby-vision-8.2": hevc("dolby-vision", SDR_COLOUR, {
    dolbyVision: { profile: 8, level: 6, compatibility: 2 },
  }),
  "dolby-vision-8.4": hevc("dolby-vision", HLG_COLOUR, {
    dolbyVision: { profile: 8, level: 4, compatibility: 4 },
  }),
  sdr: hevc("sdr", SDR_COLOUR, { profile: "Main", pixelFormat: "yuv420p", bitDepth: 8 }),
} as const satisfies Record<string, VideoStream>;

const aac: AudioTrack = { index: 1, codec: "aac", profile: "LC", channels: 2, default: true };

const probe = (video: VideoStream, extra: Partial<MediaProbe> = {}): MediaProbe => ({
  container: "mkv",
  formatName: "matroska,webm",
  durationSeconds: 600,
  startSeconds: 0,
  bitRate: 40_000_000,
  video,
  audio: [aac],
  subtitles: [],
  chapters: [],
  ...extra,
});

/** Profile 8.1 whose first picture carries an RPU, or carries none (`dolbyVisionRpu`). */
const rpu = (dolbyVisionRpu: boolean): VideoStream =>
  hevc("dolby-vision", PQ_COLOUR, {
    dolbyVision: { profile: 8, level: 6, compatibility: 1 },
    dolbyVisionRpu,
  });

/** A device on HLS with AAC that plays `videoCodecs` on a screen that shows `hdrScreen`. */
const client = (
  videoCodecs: ClientCapabilities["videoCodecs"],
  hdrScreen: ClientCapabilities["hdrScreen"],
): ClientCapabilities => ({
  containers: ["mp4", "mov"],
  videoCodecs,
  audioCodecs: [{ codec: "aac", maxChannels: 8 }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: false,
  hdrScreen,
});

/** What an iPhone plays: H.264, and HEVC Main and Main 10 in HDR10, HLG, and Dolby Vision. */
const IPHONE_CODECS: ClientCapabilities["videoCodecs"] = [
  { codec: "h264", maxLevel: 52, maxBitDepth: 8, powerEfficient: true },
  {
    codec: "hevc",
    profiles: ["Main", "Main 10"],
    maxBitDepth: 10,
    dynamicRanges: ["hdr10", "hlg", "dolby-vision"],
    powerEfficient: true,
  },
];

/** An iPhone on its own HDR screen. */
const iphone = client(IPHONE_CODECS, ["hdr10", "hlg"]);

/** The same iPhone mirrored to an SDR screen: it still decodes HDR, which it would tone-map. */
const sdrScreen = client(IPHONE_CODECS, undefined);

/** A device that plays HEVC Main 10 in HDR10 and HLG on an HDR screen, and nothing else. */
const hevcOnly = client(
  [
    {
      codec: "hevc",
      profiles: ["Main", "Main 10"],
      maxBitDepth: 10,
      dynamicRanges: ["hdr10", "hlg"],
    },
  ],
  ["hdr10", "hlg"],
);

/** A cap that makes every 4K source encode. */
const CAPPED = { quality: { maxHeight: 1080 } } as const;

/** Decides on a server whose `domains` and CPU verified everything, except what `refused` picks. */
const decide = (
  domains: ReadonlyArray<GpuDomain>,
  media: MediaProbe,
  viewer: ClientCapabilities,
  extra: Partial<DecisionOptions> = {},
  refused: (key: CapabilityKey) => boolean = () => false,
) =>
  decidePlayback(media, viewer, {
    audioIndex: undefined,
    capabilities: verifiedFor(media, domains, refused),
    ...extra,
  });

/** Refuses Quick Sync's libplacebo tone map, as a server where it is not proven does. */
const noPlacebo = (key: CapabilityKey) => key.startsWith("tonemap.qsv.placebo:");

type Encoded = Extract<VideoPlan, { readonly _tag: "Encode" }>;

const encodedOf = (plan: PlaybackPlan): Encoded => {
  if (!PlaybackPlan.$is("Hls")(plan) || !VideoPlan.$is("Encode")(plan.video)) {
    throw new Error(`not an encode: ${JSON.stringify(plan)}`);
  }

  return plan.video;
};

/** What an encode delivers and where: codec, range, height, encode key, and whether it tone-maps. */
const delivery = (plan: PlaybackPlan) => {
  const encoded = encodedOf(plan);

  return {
    codec: encoded.output.codec,
    range: encoded.output.dynamicRange,
    height: encoded.output.height,
    encode: encoded.pipeline.steps.at(-1)?.capability,
    toneMaps: encoded.pipeline.steps.some((step) => Op.$is("ToneMap")(step.op)),
  };
};

/** What an encode's last stage says it stands in for, and why (`TranscodeStage.insteadOf`). */
const encodeInstead = (video: Encoded) =>
  summaryOf(video, [], 0, SOURCES.hdr10).stages.at(-1)?.insteadOf;

/** The tone map row an encode runs, if any. */
const toneMapOf = (video: Encoded) =>
  video.pipeline.steps.find((step) => Op.$is("ToneMap")(step.op))?.impl;

/** What a replanned encode delivers, as a Quick Sync stream's plan. */
const deliver = (video: Encoded) =>
  delivery(PlaybackPlan.Hls({ mode: "transcode-qsv", video, audio: AudioPlan.None() }));

/** The video filters and encoder of the HDR10 source's run on `domain`, capped to 1080 lines. */
const argsOn = (domain: "qsv" | "vaapi" | "cpu") => {
  const video = encodedOf(
    decide(
      domain === "cpu" ? [] : [domain],
      probe(SOURCES.hdr10),
      domain === "cpu" ? hevcOnly : iphone,
      CAPPED,
    ),
  );

  const args = hlsCommand({
    input: "/media/Film (2021).mkv",
    sourceStart: 0,
    from: 0,
    videoIndex: 0,
    videoCodec: "hevc",
    video,
    audio: AudioPlan.Copy({ index: 1 }),
    audioCodec: "aac",
    copiedAudioEnd: undefined,
    segmentStarts: [0, 4],
    files: {},
    previousStart: undefined,
    outputDirectory: "/tmp/stream/1",
  }).args;

  return {
    filters: args[args.indexOf("-vf") + 1],
    encoder: args.slice(args.indexOf("-c:v"), args.indexOf("-force_key_frames")),
  };
};

describe("the HDR target", () => {
  it("keeps the source's HDR10 or HLG, as its base layer, on each GPU and the CPU", () => {
    const kept = [
      ["hdr10", "hdr10"],
      ["hdr10plus", "hdr10"],
      ["dolby-vision-7", "hdr10"],
      ["dolby-vision-8.1", "hdr10"],
      ["hlg", "hlg"],
      ["dolby-vision-8.4", "hlg"],
    ] as const;

    for (const [kind, range] of kept) {
      const source = SOURCES[kind];
      const transfer = range === "hdr10" ? "pq" : "hlg";

      for (const domain of ["qsv", "vaapi"] as const) {
        expect(delivery(decide([domain], probe(source), iphone, CAPPED)), kind).toStrictEqual({
          codec: "hevc",
          range,
          height: 1080,
          encode: `encode.${domain}.hevc:10/cbr/${transfer}`,
          toneMaps: false,
        });
      }

      expect(delivery(decide([], probe(source), hevcOnly, CAPPED)), kind).toStrictEqual({
        codec: "hevc",
        range,
        height: 1080,
        encode: `encode.cpu.hevc:10/crf/${transfer}`,
        toneMaps: false,
      });
    }

    // Profile 8.1 keeps its HDR10 base whether its first picture carries an RPU, carries none
    // (read as its base layer's own kind), or is not known (read as carrying one).
    expect(kindOf(rpu(true))).toBe("dolby-vision-8.1");
    expect(kindOf(rpu(false))).toBe("hdr10");
    expect(kindOf(SOURCES["dolby-vision-8.1"])).toBe("dolby-vision-8.1");

    for (const source of [rpu(true), rpu(false)]) {
      expect(delivery(decide(["qsv"], probe(source), iphone, CAPPED)).range).toBe("hdr10");
    }
  });

  it("keeps HDR10 from RPUs with no record over PQ, and never from profile 5's pictures without one", () => {
    // A plain copy drops the record and keeps the RPUs: over PQ pictures the stream is plain HDR10,
    // kept like any other with the RPUs dropped from its frames (every path's strip, below).
    const pq = hevc("hdr10", PQ_COLOUR, { dolbyVisionRpu: true });

    expect(kindOf(pq)).toBe("hdr10");
    expect(delivery(decide(["qsv"], probe(pq), iphone, CAPPED))).toMatchObject({
      range: "hdr10",
      encode: "encode.qsv.hevc:10/cbr/pq",
    });

    // Over pictures that state no transfer (profile 5's IPT) only the RPU explains them: mapped to
    // SDR through it where libplacebo is proven, else planned in the SDR reading, and in neither
    // reading is HDR offered, so an HDR screen gets what an SDR one does.
    const ipt = hevc("sdr", {}, { dolbyVisionRpu: true });

    expect(kindOf(ipt)).toBe("dolby-vision-no-record");

    for (const refused of [() => false, noPlacebo]) {
      const onHdrScreen = decide(["qsv"], probe(ipt), iphone, CAPPED, refused);

      expect(onHdrScreen).toStrictEqual(decide(["qsv"], probe(ipt), sdrScreen, CAPPED, refused));
      expect(delivery(onHdrScreen).range).toBe("sdr");
    }
  });

  it("is never offered for a source whose frame rate the probe could not read", () => {
    // Apple's players refuse an HDR variant without FRAME-RATE, and there is no rate to state: such
    // a file plays as SDR from its media playlist, as an SDR screen gets it.
    const rateless = hevc("hdr10", PQ_COLOUR, { frameRate: undefined });

    for (const domains of [["qsv"], ["vaapi"], []] as const) {
      const viewer = domains.length === 0 ? hevcOnly : iphone;
      const onHdrScreen = decide(domains, probe(rateless), viewer, CAPPED);

      const onSdrScreen = decide(
        domains,
        probe(rateless),
        client(viewer.videoCodecs, undefined),
        CAPPED,
      );

      expect(delivery(onHdrScreen).range).toBe("sdr");
      expect(onHdrScreen).toStrictEqual(onSdrScreen);
    }
  });

  it("is never offered for a probe without a colour description: it plans as for an SDR screen", () => {
    // A stored probe of revision 2 carries no colour: an HDR10 file reads as HDR10 by its range,
    // and a Dolby Vision one as `dolby-vision-unread`. Until the file is probed again, a screen
    // that shows HDR gets what one that does not gets: no HDR target.
    const unread = {
      hdr10: hevc("hdr10", undefined),
      hlg: hevc("hlg", undefined),
      "dolby-vision-8.1": hevc("dolby-vision", undefined, {
        dolbyVision: { profile: 8, level: 6, compatibility: 1 },
      }),
    };

    expect(kindOf(unread["dolby-vision-8.1"])).toBe("dolby-vision-unread");

    for (const [kind, source] of Object.entries(unread)) {
      for (const domains of [["qsv"], ["vaapi"], []] as const) {
        const onHdrScreen = decide(domains, probe(source), iphone, CAPPED);

        expect(onHdrScreen, `${kind} on ${domains.join() || "cpu"}`).toStrictEqual(
          decide(domains, probe(source), sdrScreen, CAPPED),
        );
        expect(delivery(onHdrScreen).range, kind).toBe("sdr");
      }
    }
  });

  it("maps to SDR every kind the table keeps no HDR of", () => {
    // A record its pictures contradict (id 1 names PQ; the stream states HLG) is Dolby Vision the
    // table cannot explain: never kept as HDR, mapped through its RPU.
    const contradicted = hevc("dolby-vision", HLG_COLOUR, {
      dolbyVision: { profile: 8, level: 6, compatibility: 1 },
      dolbyVisionRpu: true,
    });

    expect(kindOf(contradicted)).toBe("dolby-vision-other");
    expect(delivery(decide(["qsv"], probe(contradicted), iphone, CAPPED))).toMatchObject({
      range: "sdr",
      toneMaps: true,
    });
    expect(
      delivery(decide(["qsv"], probe(SOURCES["dolby-vision-5"]), iphone, CAPPED)),
    ).toMatchObject({
      range: "sdr",
      encode: "encode.qsv.hevc:8/cbr",
      toneMaps: true,
    });

    for (const kind of ["dolby-vision-8.2", "sdr"] as const) {
      expect(delivery(decide(["qsv"], probe(SOURCES[kind]), iphone, CAPPED)), kind).toStrictEqual({
        codec: "hevc",
        range: "sdr",
        height: 1080,
        encode: "encode.qsv.hevc:8/cbr",
        toneMaps: false,
      });
    }
  });

  it("is never offered to a screen that does not show the source's HDR", () => {
    const toSdr = delivery(decide(["qsv"], probe(SOURCES.hdr10), sdrScreen, CAPPED));

    expect(toSdr).toStrictEqual({
      codec: "hevc",
      range: "sdr",
      height: 1080,
      encode: "encode.qsv.hevc:8/cbr",
      toneMaps: true,
    });
    expect(
      delivery(decide(["qsv"], probe(SOURCES.hlg), client(IPHONE_CODECS, ["hdr10"]), CAPPED)),
    ).toMatchObject({ range: "sdr", toneMaps: true });
    // A client that lists HLG for its screen but not for HEVC does not play HLG HEVC.
    expect(
      delivery(
        decide(
          ["qsv"],
          probe(SOURCES.hlg),
          client(
            [{ codec: "h264" }, { codec: "hevc", maxBitDepth: 10, dynamicRanges: ["hdr10"] }],
            ["hdr10", "hlg"],
          ),
          CAPPED,
        ),
      ),
    ).toMatchObject({ range: "sdr", toneMaps: true });
  });

  it("plans a client that shows no HDR, and every SDR source, as without the target", () => {
    const codecs = fc.subarray([
      { codec: "h264" },
      { codec: "h264", maxLevel: 41 },
      { codec: "hevc" },
      { codec: "hevc", profiles: ["Main"] },
      { codec: "hevc", profiles: ["Main 10"], maxBitDepth: 10 },
      { codec: "hevc", maxBitDepth: 10, dynamicRanges: ["hdr10", "hlg"], maxLevel: 153 },
      { codec: "av1", powerEfficient: true },
      { codec: "av1", maxBitDepth: 10, dynamicRanges: ["hdr10"] },
    ] as const);

    fc.assert(
      fc.property(
        codecs,
        fc.constantFrom("hdr10", "hlg", undefined),
        fc.constantFrom(undefined, [] as const, ["hdr10", "hlg"] as const),
        (videoCodecs, kept, hdrScreen) => {
          const device = client(videoCodecs, hdrScreen);
          const sdr = outputTargets(device, undefined);
          const targets = outputTargets(device, kept);

          // Without a screen that shows HDR, or from a source with none, the ladder is SDR's;
          // with both, at most an HDR target comes first, before SDR's ladder unchanged.
          if (hdrScreen === undefined || hdrScreen.length === 0 || kept === undefined) {
            expect(targets).toStrictEqual(sdr);
          } else {
            expect(targets.filter((target) => target.colour === "sdr")).toStrictEqual(sdr);
            expect(
              targets.slice(0, targets.length - sdr.length).map((target) => target.colour),
            ).toStrictEqual(targets.length > sdr.length ? [kept] : []);
          }
        },
      ),
    );
  });

  it("keeps a copy's precedence: an HDR original the client plays is never encoded", () => {
    const plan = decide(["qsv"], probe(SOURCES.hdr10), iphone);

    assert.isTrue(PlaybackPlan.$is("Hls")(plan) && VideoPlan.$is("Copy")(plan.video));
  });

  it("encodes HDR on the CPU only for a client that plays nothing but HEVC", () => {
    const plan = decide([], probe(SOURCES.hdr10), iphone, CAPPED);

    expect(delivery(plan)).toMatchObject({ codec: "h264", range: "sdr", toneMaps: true });
    expect(encodeInstead(encodedOf(plan))).toStrictEqual({
      impl: "encode.cpu.hevc:10/crf/pq",
      reason: "slower",
    });
  });

  it("maps to SDR, and says why, where no proven HDR encode is left or a subtitle is drawn in", () => {
    const unproven = decide(["qsv"], probe(SOURCES.hdr10), iphone, CAPPED, (key) =>
      key.startsWith("encode.qsv.hevc:10/"),
    );

    expect(delivery(unproven)).toMatchObject({
      range: "sdr",
      encode: "encode.qsv.hevc:8/cbr",
      toneMaps: true,
    });
    expect(encodeInstead(encodedOf(unproven))).toStrictEqual({
      impl: "encode.qsv.hevc:10/cbr/pq",
      reason: "unproven",
    });

    const subtitled = probe(SOURCES.hdr10, {
      subtitles: [
        {
          index: 2,
          codec: "hdmv_pgs_subtitle",
          kind: "bitmap",
          default: false,
          forced: false,
          hearingImpaired: false,
        },
      ],
    });

    const burned = decide(["qsv"], subtitled, iphone, {
      burnSubtitle: BurnRequest.Image({ stream: 2 }),
    });

    expect(delivery(burned)).toMatchObject({ range: "sdr", toneMaps: true });
    expect(encodeInstead(encodedOf(burned))).toStrictEqual({
      impl: "encode.qsv.hevc:10/cbr/pq",
      reason: "unsuited",
    });

    const kept = decide(["qsv"], probe(SOURCES.hdr10), iphone, CAPPED);

    expect(encodeInstead(encodedOf(kept))).toBeUndefined();
    expect(
      encodeInstead(encodedOf(decide(["qsv"], probe(SOURCES.hdr10), sdrScreen, CAPPED))),
    ).toBeUndefined();
  });

  it("replans a failed HDR run within its intent, to SDR, as recovery does", () => {
    const media = probe(SOURCES.hdr10);
    const kept = encodedOf(decide(["qsv"], media, iphone, CAPPED));
    const snapshot = verifiedFor(media, ["qsv"]);

    // A probe reproduced the HDR encode's failure: that key alone is quarantined.
    const quarantined = replan(SOURCES.hdr10, kept.intent, {
      ...snapshot,
      verified: new Set(
        [...snapshot.verified].filter((key) => !key.startsWith("encode.qsv.hevc:10/")),
      ),
    });

    // Only this file failed there: the stream keeps off the HEVC row.
    const excluded = replan(SOURCES.hdr10, kept.intent, {
      ...snapshot,
      excluded: new Set([ImplId("encode.qsv.hevc")]),
    });

    const replanned = (result: typeof quarantined): Encoded =>
      Result.getOrThrowWith(result, (reason) => new Error(reason));

    expect(deliver(replanned(quarantined))).toMatchObject({
      codec: "hevc",
      range: "sdr",
      toneMaps: true,
    });
    expect(deliver(replanned(excluded))).toMatchObject({
      codec: "h264",
      range: "sdr",
      toneMaps: true,
    });
    expect(encodeInstead(replanned(excluded))).toStrictEqual({
      impl: "encode.qsv.hevc:10/cbr/pq",
      reason: "excluded",
    });
    expect(encodeInstead(replanned(quarantined))).toStrictEqual({
      impl: "encode.qsv.hevc:10/cbr/pq",
      reason: "unproven",
    });
  });

  it("falls back from a failed HDR encode to the chain an SDR screen gets, tone map and all", () => {
    // 1080 lines: libplacebo keeps up on both GPUs. 2160 lines (AV1, which the iPhone does not
    // play, so it is encoded at full size): Intel's own tone map is the faster one there.
    const cases = [
      { source: SOURCES.hdr10, extra: CAPPED, toneMap: "placebo" },
      {
        source: hevc("hdr10", PQ_COLOUR, { codec: "av1", profile: "Main" }),
        extra: {},
        toneMap: "own",
      },
    ] as const;

    for (const domain of ["qsv", "vaapi"] as const) {
      for (const { source, extra, toneMap } of cases) {
        const media = probe(source);
        const failed = (key: CapabilityKey) => key.startsWith(`encode.${domain}.hevc:10/`);
        const kept = encodedOf(decide([domain], media, iphone, extra));
        const sdr = encodedOf(decide([domain], media, sdrScreen, extra, failed));

        const fallback = Result.getOrThrowWith(
          replan(source, kept.intent, verifiedFor(media, [domain], failed)),
          (reason) => new Error(reason),
        );

        expect(kept.output.dynamicRange).toBe("hdr10");
        expect(fallback.pipeline).toEqual(sdr.pipeline);
        expect(fallback.output).toEqual(sdr.output);
        expect(toneMapOf(sdr)).toBe(
          toneMap === "placebo" ? `tonemap.${domain}.placebo` : `tonemap.${domain}`,
        );
      }
    }
  });

  it("states the lowest level that holds the encode, and names it in the variant", () => {
    const constraints = { qsv: "90", vaapi: "B0", cpu: "90" } as const;

    for (const domain of ["qsv", "vaapi", "cpu"] as const) {
      const plan = decide(
        domain === "cpu" ? [] : [domain],
        probe(SOURCES.hdr10),
        domain === "cpu" ? hevcOnly : iphone,
        CAPPED,
      );

      const encoded = encodedOf(plan);
      const encode = encoded.pipeline.steps.at(-1)?.op;

      // 1920x1080 at 24 fps and HEVC's 6 Mb/s: level 4.0, the lowest that holds it.
      assert.isTrue(encode !== undefined && Op.$is("Encode")(encode) && encode.level === 120);
      expect(encodeDomain(encoded.pipeline)).toBe(domain);
      expect(variantOf(encoded, AudioPlan.Copy({ index: 1 }), aac)?.codecs).toStrictEqual([
        `hvc1.2.4.L120.${constraints[domain]}`,
        "mp4a.40.2",
      ]);
    }
  });

  it("renders each path's HDR chain: Main 10 at the stated level, in the source's colour, no tone map", () => {
    // Every path drops dynamic metadata from the frames it encodes, keeping HDR10's static data.
    const strips = [
      "sidedata=mode=delete:type=DYNAMIC_HDR_PLUS",
      "sidedata=mode=delete:type=DYNAMIC_HDR_VIVID",
      "sidedata=mode=delete:type=DOVI_METADATA",
      "sidedata=mode=delete:type=DOVI_RPU_BUFFER",
    ];

    expect(argsOn("qsv")).toStrictEqual({
      filters: [
        "hwmap",
        "format=qsv",
        "vpp_qsv=w=1920:h=1080:format=p010:out_color_matrix=bt2020nc:out_color_primaries=bt2020:out_color_transfer=smpte2084",
        ...strips,
        "fps=source_fps",
      ].join(","),
      encoder: [
        "-c:v",
        "hevc_qsv",
        "-preset",
        "veryfast",
        "-profile:v",
        "main10",
        "-tier",
        "main",
        "-level",
        "40",
        "-b:v",
        "6000000",
        "-maxrate",
        "6000000",
        "-bufsize",
        "12000000",
        "-forced_idr",
        "1",
        "-tag:v",
        "hvc1",
      ],
    });
    expect(argsOn("vaapi")).toStrictEqual({
      filters: ["scale_vaapi=w=1920:h=1080:format=p010", ...strips].join(","),
      encoder: [
        "-c:v",
        "hevc_vaapi",
        "-profile:v",
        "main10",
        "-level",
        "120",
        "-b:v",
        "6000000",
        "-maxrate",
        "6000000",
        "-bufsize",
        "12000000",
        "-tag:v",
        "hvc1",
      ],
    });
    expect(argsOn("cpu")).toStrictEqual({
      filters: ["scale=1920:1080:flags=bicubic", "format=yuv420p10le", ...strips].join(","),
      encoder: [
        "-c:v",
        "libx265",
        "-preset",
        "superfast",
        "-profile:v",
        "main10",
        "-crf",
        "23",
        "-maxrate",
        "6000000",
        "-bufsize",
        "12000000",
        "-forced-idr",
        "1",
        "-x265-params",
        "log-level=error:open-gop=0:level-idc=40",
        "-tag:v",
        "hvc1",
      ],
    });
  });

  it("is served as a multivariant playlist of one variant that states its range", () => {
    const pq = encodedOf(decide(["vaapi"], probe(SOURCES.hdr10), iphone, CAPPED));
    const hlg = encodedOf(decide(["qsv"], probe(SOURCES.hlg), iphone, CAPPED));
    const variant = variantOf(pq, AudioPlan.Aac({ index: 1 }), aac);

    assert.isDefined(variant);
    expect(renderMultivariant(variant, "video.m3u8?t=1")).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        '#EXT-X-STREAM-INF:BANDWIDTH=9192000,AVERAGE-BANDWIDTH=6192000,CODECS="hvc1.2.4.L120.B0,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=24.000,VIDEO-RANGE=PQ',
        "video.m3u8?t=1",
        "",
      ].join("\n"),
    );
    expect(variantOf(hlg, AudioPlan.None(), undefined)).toMatchObject({
      codecs: ["hvc1.2.4.L120.90"],
      videoRange: "HLG",
    });
    expect(
      variantOf(
        encodedOf(decide(["qsv"], probe(SOURCES.hdr10), sdrScreen, CAPPED)),
        AudioPlan.None(),
        undefined,
      ),
    ).toBeUndefined();
  });

  it("leaves downloads SDR, whatever screen the device declares", () => {
    // A device that plays only HEVC, on an HDR screen: a stream to it keeps HDR10 even on the CPU,
    // where downloads encode, so only the download's own client keeps the file SDR.
    const download = decideDownload(probe(SOURCES.hdr10), hevcOnly, "standard", {
      audioIndex: undefined,
      capabilities: verifiedFor(probe(SOURCES.hdr10), ["qsv"]),
      sizeBytes: 4_000_000_000,
    });

    assert.isTrue(DownloadPlan.$is("Mp4")(download) && VideoPlan.$is("Encode")(download.video));
    expect(
      DownloadPlan.$is("Mp4")(download) && VideoPlan.$is("Encode")(download.video)
        ? [download.video.output.codec, download.video.output.dynamicRange]
        : undefined,
    ).toStrictEqual(["hevc", "sdr"]);
    expect(delivery(decide([], probe(SOURCES.hdr10), hevcOnly, CAPPED)).range).toBe("hdr10");
  });

  it("decodes a screen's HDR format it does not know, and matches nothing with it", () => {
    const decoded = Schema.decodeSync(ClientCapabilities)({
      containers: ["mp4"],
      videoCodecs: IPHONE_CODECS,
      audioCodecs: [{ codec: "aac" }],
      maxWidth: 3840,
      maxHeight: 2160,
      hls: true,
      mse: false,
      hdrScreen: ["hlg", "hdr10-plus-pro"],
    });

    expect(decoded.hdrScreen).toStrictEqual(["hlg", "hdr10-plus-pro"]);
    expect(delivery(decide(["qsv"], probe(SOURCES.hdr10), decoded, CAPPED))).toMatchObject({
      range: "sdr",
    });
    expect(delivery(decide(["qsv"], probe(SOURCES.hlg), decoded, CAPPED))).toMatchObject({
      range: "hlg",
    });
  });
});
