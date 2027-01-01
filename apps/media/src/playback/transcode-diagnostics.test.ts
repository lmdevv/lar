import { assert, describe, it } from "@effect/vitest";

import { EpochMillis } from "@lar-media/contracts/units";

import {
  capabilityOf,
  empty,
  Evidence,
  record,
  withBuild,
  withDevice,
} from "./capability-inventory.ts";
import { Result } from "effect";

import { VideoPlan } from "./playback-decision.ts";
import { summaryOf, transcodingReport } from "./transcode-diagnostics.ts";
import type { VideoStream } from "../media/media-probe.ts";
import {
  candidateKeys,
  type CapabilitySnapshot,
  planVideo,
  sourceOf,
  type VideoIntent,
} from "./video-pipeline.ts";
import { type Burn, capabilityKey, ImplId, Op, sdrTarget, type SourceVideo } from "./video-ops.ts";
import { SDR_BT709 } from "../testing/colours.ts";

const AT = 1_760_000_000_000;

/** What the report says of a Quick Sync device whose driver line names `userDriver`. */
const reportedDriver = (userDriver: string): string | null | undefined =>
  transcodingReport(
    withDevice(empty, {
      domain: "qsv",
      node: "/dev/dri/renderD128",
      opened: true,
      pci: "8086:56a5 rev 05",
      kernelDriver: "i915",
      userDriver,
      at: AT,
    }),
    AT,
  ).devices[0]?.userDriver;

/** What the report says of a build whose version line is `version`. */
const reportedVersion = (version: string): string | null | undefined =>
  transcodingReport(
    withBuild(empty, { version, kernel: "6.18.63", features: new Set(), at: AT }),
    AT,
  ).build?.version;

describe("the transcoding report's identities", () => {
  it("reports the selected CUDA card by product name and PCI address", () => {
    const card = {
      domain: "nvenc",
      node: "cuda:0",
      opened: true,
      model: "NVIDIA GeForce RTX 3090",
      bus: "0000:0a:00.0",
      pci: "10de:2204 rev a1",
      kernelDriver: "nvidia",
    } as const;

    const inventory = withDevice(empty, { ...card, userDriver: "NVIDIA - 620.73.04", at: AT });

    assert.deepStrictEqual(transcodingReport(inventory, AT).devices, [
      { ...card, userDriver: "NVIDIA 620.73.04", checkedAt: EpochMillis.make(AT) },
    ]);
  });

  it("names a driver by name and version alone, and none past 64 characters", () => {
    assert.strictEqual(
      reportedDriver("Intel iHD driver for Intel(R) Gen Graphics - 25.2.6 (/srv/a.mkv)"),
      "Intel iHD driver for Intel(R) Gen Graphics 25.2.6",
    );

    const long = `Intel iHD driver for Intel(R) Gen Graphics on a Card Named At Length - 25.2.6`;

    assert.isNull(reportedDriver(long));
    assert.isNull(reportedDriver("a line in some other form"));
  });

  it("names ffmpeg's version from its version line alone, and none past 64 characters", () => {
    assert.strictEqual(reportedVersion("ffmpeg version 9.0.2 Copyright (c) 2000-2026"), "9.0.2");
    assert.isNull(reportedVersion(`ffmpeg version ${"9".repeat(65)} Copyright`));
    assert.isNull(reportedVersion("built with gcc 14"));
  });
});

describe("the transcoding report's capabilities", () => {
  it("says a probe was refused, and sets its key aside for no time", () => {
    const key = capabilityKey(ImplId("decode.vaapi"), "mpeg2video/yuv420p");

    const rejected = Evidence.Probe({
      at: AT,
      outcome: "rejected",
      source: undefined,
      detail: "",
      millis: 150,
    });

    const inventory = record(empty, key, rejected, capabilityOf(empty, key).epoch);
    const [reported] = transcodingReport(inventory, AT).capabilities;

    assert.strictEqual(reported?.key, key);
    assert.strictEqual(reported?.status, "unsupported");
    assert.strictEqual(reported?.source, "probe");
    assert.strictEqual(reported?.reason, "refused");
    assert.isNull(reported?.quarantineEndsAt);
  });

  it("says a probe crashed, and when the key it set aside is probed again", () => {
    const key = capabilityKey(ImplId("decode.vaapi"), "mpeg2video/yuv420p");

    const crashed = Evidence.Probe({
      at: AT,
      outcome: "crashed",
      source: undefined,
      detail: "",
      millis: 150,
    });

    const inventory = record(empty, key, crashed, capabilityOf(empty, key).epoch);
    const [reported] = transcodingReport(inventory, AT).capabilities;

    assert.strictEqual(reported?.key, key);
    assert.strictEqual(reported?.source, "probe");
    assert.strictEqual(reported?.reason, "crashed");
    assert.strictEqual(reported?.quarantineEndsAt, EpochMillis.make(AT + 15 * 60_000));
  });
});

describe("the stage summary", () => {
  it("says a source read two ways was read as SDR where no libplacebo is proven to read its RPU", () => {
    // Profile 5's IPT with RPUs and no record, as a plain copy leaves it.
    const video: VideoStream = {
      index: 0,
      codec: "hevc",
      bitDepth: 10,
      width: 1920,
      height: 1080,
      dynamicRange: "sdr",
      colour: { range: "limited" },
      dolbyVisionRpu: true,
    };

    const source = sourceOf(video);

    const intent: VideoIntent = {
      targets: [sdrTarget("h264")],
      frameRate: 24,
      bounds: { width: 1920, height: 1080 },
      cpuEncodeBounds: { width: 1920, height: 1080 },
      maxBitrate: undefined,
      burn: undefined,
    };

    const bound: CapabilitySnapshot = {
      domains: [{ domain: "qsv", device: "/dev/dri/renderD128" }],
      verified: new Set(),
      excluded: new Set(),
    };

    const keys = [...candidateKeys(source, intent, bound).keys()];

    const summaryWith = (verified: ReadonlyArray<(typeof keys)[number]>) => {
      const planned = planVideo(source, intent, { ...bound, verified: new Set(verified) });

      if (Result.isFailure(planned)) throw new Error(JSON.stringify(planned.failure));
      const summary = summaryOf(VideoPlan.Encode({ intent, ...planned.success }), [], 1, video);

      return { source: summary.source, readAs: summary.readAs };
    };

    assert.deepStrictEqual(summaryWith(keys), {
      source: "dolby-vision-no-record",
      readAs: undefined,
    });
    assert.deepStrictEqual(summaryWith(keys.filter((key) => !key.includes(".placebo:"))), {
      source: "dolby-vision-no-record",
      readAs: "sdr",
    });
  });

  it("names the deinterlace stage and where it ran, a CPU one between moves included with the row it stands in for", () => {
    const source: SourceVideo = {
      codec: "mpeg2video",
      pixelFormat: "yuv420p",
      depth: 8,
      colour: SDR_BT709,
      scan: "interlaced",
      width: 720,
      height: 576,
    };

    const intent: VideoIntent = {
      targets: [sdrTarget("h264")],
      frameRate: 25,
      bounds: { width: 1920, height: 1080 },
      cpuEncodeBounds: { width: 1920, height: 1080 },
      maxBitrate: undefined,
      burn: undefined,
    };

    const bound: CapabilitySnapshot = {
      domains: [{ domain: "vaapi", device: "/dev/dri/renderD128" }],
      verified: new Set(),
      excluded: new Set(),
    };

    const verified = new Set(candidateKeys(source, intent, bound).keys());

    const stagesWith = (excluded: ReadonlyArray<string>) => {
      const planned = planVideo(source, intent, {
        ...bound,
        verified,
        excluded: new Set(excluded.map((id) => ImplId(id))),
      });

      if (Result.isFailure(planned)) throw new Error(JSON.stringify(planned.failure));

      return summaryOf(VideoPlan.Encode({ intent, ...planned.success }), [], 1, undefined).stages;
    };

    assert.deepStrictEqual(stagesWith([]).slice(0, 2), [
      { op: "decode", domain: "vaapi", impl: "decode.vaapi" },
      { op: "deinterlace", domain: "vaapi", impl: "deinterlace.vaapi" },
    ]);
    assert.deepStrictEqual(stagesWith(["deinterlace.vaapi"]).slice(1, 4), [
      { op: "move", domain: "vaapi", impl: "move.vaapi>cpu", move: { from: "vaapi", to: "cpu" } },
      {
        op: "deinterlace",
        domain: "cpu",
        impl: "deinterlace.cpu",
        insteadOf: { impl: "deinterlace.vaapi", reason: "excluded" },
      },
      { op: "move", domain: "vaapi", impl: "move.cpu>vaapi", move: { from: "cpu", to: "vaapi" } },
    ]);
  });

  it("names a subtitle stage, prepared on the CPU and drawn on the GPU, or drawn on the CPU, and the GPU row a CPU stage stands in for", () => {
    const source: SourceVideo = {
      codec: "h264",
      pixelFormat: "yuv420p",
      depth: 8,
      colour: SDR_BT709,
      scan: "progressive",
      width: 1920,
      height: 1080,
    };

    const image = Op.BurnImage({
      subtitle: {
        input: 0,
        stream: 3,
        codec: "hdmv_pgs_subtitle",
        frame: {
          memory: "cpu",
          device: undefined,
          colour: SDR_BT709,
          depth: 8,
          pixelFormat: "pal8",
          scan: "progressive",
          width: 1920,
          height: 1080,
        },
      },
    });

    const text = Op.BurnText({
      subtitle: { codec: "ass", style: "styled", storage: { width: 1920, height: 1080 } },
    });

    const stagesOf = (burn: Burn, excluded: ReadonlyArray<string>) => {
      const intent: VideoIntent = {
        targets: [sdrTarget("h264")],
        frameRate: 24,
        bounds: { width: 1920, height: 1080 },
        cpuEncodeBounds: { width: 1920, height: 1080 },
        maxBitrate: undefined,
        burn,
      };

      const bound: CapabilitySnapshot = {
        domains: [{ domain: "qsv", device: "/dev/dri/renderD128" }],
        verified: new Set(),
        excluded: new Set(),
      };

      const planned = planVideo(source, intent, {
        ...bound,
        verified: new Set(candidateKeys(source, intent, bound).keys()),
        excluded: new Set(excluded.map((id) => ImplId(id))),
      });

      if (Result.isFailure(planned)) throw new Error(JSON.stringify(planned.failure));

      return summaryOf(VideoPlan.Encode({ intent, ...planned.success }), [], 1, undefined).stages;
    };

    assert.deepStrictEqual(stagesOf(image, [])[2], {
      op: "burn-image",
      domain: "qsv",
      impl: "burn-image.qsv",
      move: { from: "cpu", to: "qsv" },
    });
    assert.deepStrictEqual(stagesOf(image, ["burn-image.qsv"]).slice(2, 5), [
      { op: "move", domain: "qsv", impl: "move.qsv>cpu", move: { from: "qsv", to: "cpu" } },
      {
        op: "burn-image",
        domain: "cpu",
        impl: "burn-image.cpu",
        insteadOf: { impl: "burn-image.qsv", reason: "excluded" },
      },
      { op: "move", domain: "qsv", impl: "move.cpu>qsv", move: { from: "cpu", to: "qsv" } },
    ]);
    assert.deepStrictEqual(stagesOf(text, [])[3], {
      op: "burn-text",
      domain: "cpu",
      impl: "burn-text.cpu",
    });
  });
});
