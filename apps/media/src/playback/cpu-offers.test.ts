import { Result } from "effect";
import { describe, expect, it } from "vitest";

import { HDR10, SDR_BT709 } from "../testing/colours.ts";
import {
  encodeRowOf,
  type Figures,
  keyOf,
  type MeasuredRow,
  type RowCost,
} from "./cpu-capacity.ts";
import { candidateKeys, planVideo, type VideoIntent } from "./video-pipeline.ts";
import { hdrTarget, type OutputCodec, sdrTarget, type SourceVideo } from "./video-ops.ts";

const source: SourceVideo = {
  codec: "h264",
  pixelFormat: "yuv420p",
  depth: 8,
  colour: SDR_BT709,
  scan: "progressive",
  width: 1920,
  height: 1080,
};

/** A CPU of four that keeps up with H.264 to 1080 lines, HEVC to 720, and AV1 nowhere at 24 fps. */
const SMALL: Readonly<Record<OutputCodec, RowCost>> = {
  h264: { perFrame1080: 0.05, perFrame480: 0.012, parallelism: 4 },
  hevc: { perFrame1080: 0.12, perFrame480: 0.03, parallelism: 4 },
  av1: { perFrame1080: 2, perFrame480: 0.5, parallelism: 3 },
};

const figures = (rows: Partial<Record<OutputCodec, RowCost>>): Figures => {
  const measured: Partial<Record<MeasuredRow, RowCost>> = {};

  for (const codec of ["h264", "hevc", "av1"] as const) {
    const cost = rows[codec];

    if (cost !== undefined) measured[encodeRowOf(codec)] = cost;
  }

  return {
    key: keyOf({ model: "a small CPU", logicalCpus: 4, quota: undefined }, "ffmpeg version 9.0.1"),
    cpus: 4,
    quiet: true,
    rows: measured,
  };
};

/** What the CPU plans for a client of `codecs` capped at `height`, with `cpu` figures or none. */
const planned = (codecs: ReadonlyArray<OutputCodec>, height: number, cpu: Figures | undefined) => {
  const intent: VideoIntent = {
    targets: codecs.map(sdrTarget),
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
          "encode.cpu.hevc10": { perFrame1080: 0.3, perFrame480: 0.06, parallelism: 4 },
        },
      },
    });

    expect(delivered(plan)).toStrictEqual({
      codec: "hevc",
      height: 480,
      limited: { reason: "cpu-speed", height: 480 },
    });
  });

  it("always offers H.264, at the shortest height where it keeps up at none", () => {
    const crawling = { perFrame1080: 5, perFrame480: 2, parallelism: 1 };

    expect(delivered(planned(["h264"], 1080, figures({ h264: crawling })))).toStrictEqual({
      codec: "h264",
      height: 360,
      limited: { reason: "cpu-speed", height: 360 },
    });
  });
});
