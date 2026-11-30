import { Result } from "effect";
import { describe, expect, it } from "vitest";

import type { ClientCapabilities } from "@media/contracts/media-playback";

import type { MediaProbe } from "../media/media-probe.ts";
import { verifiedFor } from "../testing/capability-snapshots.ts";
import { HDR10, SDR_BT709 } from "../testing/colours.ts";
import {
  encodeRowOf,
  type Figures,
  keyOf,
  type MeasuredRow,
  type RowCost,
} from "./cpu-capacity.ts";
import { decidePlayback, PlaybackPlan } from "./playback-decision.ts";
import { candidateKeys, planVideo, type VideoIntent } from "./video-pipeline.ts";
import {
  hdrTarget,
  type OutputCodec,
  type OutputTarget,
  sdrTarget,
  type SourceVideo,
} from "./video-ops.ts";

const source: SourceVideo = {
  codec: "h264",
  pixelFormat: "yuv420p",
  depth: 8,
  colour: SDR_BT709,
  scan: "progressive",
  width: 1920,
  height: 1080,
};

/**
 * A CPU of four on which one encode runs at 1.25 times 24 fps up to 1080 lines in H.264 (4 / 0.05 =
 * 80 fps), to 720 in HEVC (28.6 fps at 1080, 56.5 at 720), and nowhere in AV1 (11.8 fps at 360).
 */
const SMALL: Readonly<Record<OutputCodec, RowCost>> = {
  h264: { perFrame1080: 0.05, perFrame480: 0.012 },
  hevc: { perFrame1080: 0.14, perFrame480: 0.04 },
  av1: { perFrame1080: 2, perFrame480: 0.5 },
};

const figures = (rows: Partial<Record<OutputCodec, RowCost>>): Figures => {
  const measured: Partial<Record<MeasuredRow, RowCost>> = {};

  for (const codec of ["h264", "hevc", "av1"] as const) {
    const cost = rows[codec];

    if (cost !== undefined) measured[encodeRowOf(codec)] = cost;
  }

  return {
    key: keyOf(
      "recipe",
      { model: "a small CPU", logicalCpus: 4, quota: undefined },
      "ffmpeg version 9.0.1",
    ),
    cpus: 4,
    rows: measured,
  };
};

/** What the CPU plans for a client of `targets` capped at `height`, with `cpu` figures or none. */
const plannedFor = (
  targets: ReadonlyArray<OutputTarget>,
  height: number,
  cpu: Figures | undefined,
) => {
  const intent: VideoIntent = {
    targets,
    frameRate: 24,
    bounds: { width: 1920, height },
    cpuEncodeBounds: { width: 1920, height: 1080 },
    maxBitrate: undefined,
    burn: undefined,
  };

  const keys = candidateKeys(source, intent, {
    domains: [],
    verified: new Set(),
    excluded: new Set(),
  });

  return planVideo(source, intent, {
    domains: [],
    verified: new Set(keys.keys()),
    excluded: new Set(),
    cpu,
  });
};

/** What the CPU plans for a client of `codecs` in SDR capped at `height`, with `cpu` figures or none. */
const planned = (codecs: ReadonlyArray<OutputCodec>, height: number, cpu: Figures | undefined) =>
  plannedFor(codecs.map(sdrTarget), height, cpu);

const delivered = (plan: ReturnType<typeof planned>) =>
  Result.isSuccess(plan)
    ? {
        codec: plan.success.output.codec,
        height: plan.success.output.height,
        limited: plan.success.limited,
      }
    : undefined;

describe("what the CPU offers once measured", () => {
  it("offers every software encode up to 1080 lines while the CPU is unmeasured, held by nothing", () => {
    expect(delivered(planned(["hevc"], 1080, undefined))).toStrictEqual({
      codec: "hevc",
      height: 1080,
      limited: undefined,
    });
    expect(delivered(planned(["av1"], 1080, figures({})))).toStrictEqual({
      codec: "av1",
      height: 1080,
      limited: undefined,
    });
  });

  it("encodes HEVC only as tall as one encode keeps up at, and says the CPU's speed held it", () => {
    expect(delivered(planned(["hevc"], 1080, figures(SMALL)))).toStrictEqual({
      codec: "hevc",
      height: 720,
      limited: { reason: "cpu-speed", height: 720 },
    });
  });

  it("names no limit where the client's own cap holds the picture lower than the CPU would", () => {
    expect(delivered(planned(["hevc"], 480, figures(SMALL)))).toStrictEqual({
      codec: "hevc",
      height: 480,
      limited: undefined,
    });
  });

  it("names no limit where the client's level, not the CPU, sets the size", () => {
    // HEVC level 3 holds a picture to 552,960 pixels, under the 720 lines the CPU allows here.
    const plan = delivered(plannedFor([{ ...sdrTarget("hevc"), level: 90 }], 1080, figures(SMALL)));

    expect(plan?.codec).toBe("hevc");
    expect(plan?.height).toBeLessThan(720);
    expect(plan?.limited).toBeUndefined();
  });

  it("offers no AV1 on a CPU that keeps up with it nowhere, and H.264 in its place", () => {
    expect(delivered(planned(["av1", "h264"], 1080, figures(SMALL)))).toStrictEqual({
      codec: "h264",
      height: 1080,
      limited: undefined,
    });
    expect(Result.isFailure(planned(["av1"], 1080, figures(SMALL)))).toBe(true);
  });

  it("keeps HDR10 as HEVC Main 10 only as tall as its own 10-bit row keeps up at", () => {
    const hdr: SourceVideo = {
      ...source,
      codec: "hevc",
      pixelFormat: "yuv420p10le",
      depth: 10,
      colour: HDR10,
    };

    const intent: VideoIntent = {
      targets: [hdrTarget("hdr10")],
      frameRate: 24,
      bounds: { width: 1920, height: 1080 },
      cpuEncodeBounds: { width: 1920, height: 1080 },
      maxBitrate: undefined,
      burn: undefined,
    };

    const keys = candidateKeys(hdr, intent, {
      domains: [],
      verified: new Set(),
      excluded: new Set(),
    });

    const cpu = figures(SMALL);

    const plan = planVideo(hdr, intent, {
      domains: [],
      verified: new Set(keys.keys()),
      excluded: new Set(),
      cpu: {
        ...cpu,
        rows: {
          ...cpu.rows,
          // 22.4 fps at 720 lines, 34.9 at 576.
          "encode.cpu.hevc10": { perFrame1080: 0.4, perFrame480: 0.08 },
        },
      },
    });

    expect(delivered(plan)).toStrictEqual({
      codec: "hevc",
      height: 576,
      limited: { reason: "cpu-speed", height: 576 },
    });
  });

  it("refuses an HDR source whose every encode is too slow as one with no target, not as one needing a GPU's tone map", () => {
    const film: MediaProbe = {
      container: "mkv",
      formatName: "matroska,webm",
      durationSeconds: 600,
      startSeconds: 0,
      bitRate: undefined,
      video: {
        index: 0,
        codec: "hevc",
        profile: "Main 10",
        level: 153,
        bitDepth: 10,
        pixelFormat: "yuv420p10le",
        width: 1920,
        height: 1080,
        frameRate: 24,
        dynamicRange: "hdr10",
        colour: {
          transfer: "smpte2084",
          primaries: "bt2020",
          matrix: "bt2020nc",
          range: "limited",
          mastering: { minLuminance: 0.005, maxLuminance: 1000 },
        },
      },
      audio: [{ index: 1, codec: "aac", channels: 2, default: true }],
      subtitles: [],
      chapters: [],
    };

    const av1Only: ClientCapabilities = {
      containers: [],
      videoCodecs: [{ codec: "av1", maxBitDepth: 10, dynamicRanges: ["hdr10"] }],
      audioCodecs: [{ codec: "aac" }],
      maxWidth: 1920,
      maxHeight: 1080,
      hls: false,
      mse: true,
    };

    const decide = (cpu: Figures | undefined) =>
      decidePlayback(film, av1Only, {
        audioIndex: undefined,
        capabilities: { ...verifiedFor(film), cpu },
      });

    // The CPU maps the colour and encodes AV1 while its speed is unmeasured.
    expect(PlaybackPlan.$is("Hls")(decide(undefined))).toBe(true);

    const refused = decide(figures(SMALL));

    expect(PlaybackPlan.$is("Unsupported")(refused) ? refused.reason : "planned").toBe(
      "no-transcode-target",
    );
  });

  it("always offers H.264, at the shortest height where it keeps up at none", () => {
    const crawling = { perFrame1080: 5, perFrame480: 2 };

    expect(delivered(planned(["h264"], 1080, figures({ h264: crawling })))).toStrictEqual({
      codec: "h264",
      height: 360,
      limited: { reason: "cpu-speed", height: 360 },
    });
  });
});
