import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";

import * as Inventory from "../playback/capability-inventory.ts";
import * as StreamSessions from "../playback/stream-sessions.ts";
import * as TranscodeCapabilities from "../playback/transcode-capabilities.ts";
import { capabilityKey, type GpuDomain, ImplId } from "../playback/video-ops.ts";
import { planBackgroundDecode } from "./background-video.ts";
import type { VideoStream } from "./media-probe.ts";

const video = (overrides: Partial<VideoStream> = {}): VideoStream => ({
  index: 0,
  codec: "hevc",
  pixelFormat: "yuv420p10le",
  bitDepth: 10,
  width: 1920,
  height: 1080,
  dynamicRange: "sdr",
  ...overrides,
});

const verifiedEntry = (
  impl: string,
  variant: string,
): [ReturnType<typeof capabilityKey>, Inventory.Capability] => {
  const key = capabilityKey(ImplId(impl), variant);

  return [
    key,
    {
      key,
      status: "verified",
      epoch: 1,
      evidence: [],
      quarantine: Option.none(),
      retryAt: 0,
      inconclusive: 0,
    },
  ];
};

const capabilitiesOf = (inventory: Inventory.Inventory) =>
  TranscodeCapabilities.Service.of({
    current: () => Effect.die("unused"),
    resolve: () => Effect.die("unused"),
    diagnose: () => Effect.die("unused"),
    inventory: Effect.succeed(inventory),
    hardwareEncoder: Effect.undefined,
  });

const sessionsOf = (activeCount: number) =>
  StreamSessions.Service.of({
    negotiate: () => Effect.die("unused"),
    playlist: () => Effect.die("unused"),
    init: () => Effect.die("unused"),
    segment: () => Effect.die("unused"),
    seek: () => Effect.die("unused"),
    stop: () => Effect.die("unused"),
    openStream: () => Effect.succeedNone,
    activeCount: Effect.succeed(activeCount),
    runsAwaitingExit: Effect.succeed(0),
  });

const planWith = (
  stream: VideoStream,
  options: Parameters<typeof planBackgroundDecode>[1],
  inventory: Inventory.Inventory,
  activeCount = 0,
) =>
  planBackgroundDecode(stream, options).pipe(
    Effect.provideService(TranscodeCapabilities.Service, capabilitiesOf(inventory)),
    Effect.provideService(StreamSessions.Service, sessionsOf(activeCount)),
  );

const inventoryWith = (
  domain: GpuDomain,
  node: string,
  entries: ReadonlyArray<readonly [string, string]>,
): Inventory.Inventory => ({
  ...Inventory.empty,
  devices: new Map([
    [
      domain,
      {
        domain,
        node,
        opened: true,
        pci: undefined,
        kernelDriver: undefined,
        userDriver: undefined,
        at: 0,
      },
    ],
  ]),
  capabilities: new Map(entries.map(([impl, variant]) => verifiedEntry(impl, variant))),
});

describe("background video decode planning", () => {
  it.effect("falls back to bounded CPU threads when TranscodeCapabilities is absent", () =>
    Effect.gen(function* () {
      const plan = yield* planBackgroundDecode(video(), { hdr: false });

      assert.strictEqual(plan.domain, "cpu");
      assert.include(plan.inputPrefix, "-threads");
      assert.deepStrictEqual(plan.scaleAndDownload(256, 144), []);
    }),
  );

  it.effect("selects verified nvenc decode and VRAM scaling when idle", () =>
    Effect.gen(function* () {
      const inv = inventoryWith("nvenc", "cuda:0", [
        ["decode.nvenc", "hevc/yuv420p10le"],
        ["scale.nvenc", "10>8"],
        ["move.nvenc>cpu", "nv12"],
      ]);

      const plan = yield* planWith(video(), { hdr: false }, inv);

      assert.strictEqual(plan.domain, "nvenc");
      assert.include(plan.inputPrefix, "cuda=cu:0");
      assert.deepStrictEqual(plan.scaleAndDownload(256, 144), [
        "scale_cuda=w=256:h=144:format=nv12:passthrough=0",
        "hwdownload",
        "format=nv12",
      ]);
    }),
  );

  it.effect("keeps 10-bit p010le surfaces through download for HDR tone mapping", () =>
    Effect.gen(function* () {
      const inv = inventoryWith("nvenc", "cuda:0", [
        ["decode.nvenc", "hevc/yuv420p10le"],
        ["scale.nvenc", "10>10"],
        ["move.nvenc>cpu", "p010le"],
      ]);

      const plan = yield* planWith(video({ dynamicRange: "hdr10" }), { hdr: true }, inv);

      assert.strictEqual(plan.domain, "nvenc");
      assert.deepStrictEqual(plan.scaleAndDownload(256, 144), [
        "scale_cuda=w=256:h=144:format=p010le:passthrough=0",
        "hwdownload",
        "format=p010le",
      ]);
    }),
  );

  it.effect("yields the GPU back to CPU whenever a live playback transcode is active", () =>
    Effect.gen(function* () {
      const inv = inventoryWith("nvenc", "cuda:0", [
        ["decode.nvenc", "hevc/yuv420p10le"],
        ["scale.nvenc", "10>8"],
        ["move.nvenc>cpu", "nv12"],
      ]);

      const plan = yield* planWith(video(), { hdr: false }, inv, 1);

      assert.strictEqual(plan.domain, "cpu");
    }),
  );

  it.effect("skips GPU initialization overhead for short 8-bit H.264 windows when requested", () =>
    Effect.gen(function* () {
      const inv = inventoryWith("nvenc", "cuda:0", [
        ["decode.nvenc", "h264/yuv420p"],
        ["scale.nvenc", "8>8"],
        ["move.nvenc>cpu", "nv12"],
      ]);

      const h264 = video({ codec: "h264", pixelFormat: "yuv420p", bitDepth: 8 });
      const skipped = yield* planWith(h264, { hdr: false, skipLightH264: true }, inv);
      const used = yield* planWith(h264, { hdr: false, skipLightH264: false }, inv);

      assert.strictEqual(skipped.domain, "cpu");
      assert.strictEqual(used.domain, "nvenc");
    }),
  );

  it.effect("supports verified QSV and VA-API decode and scaling chains", () =>
    Effect.gen(function* () {
      const qsv = inventoryWith("qsv", "/dev/dri/renderD128", [
        ["decode.qsv", "hevc/yuv420p"],
        ["scale.qsv", "8>8"],
        ["move.qsv>cpu", "nv12"],
      ]);

      const vaapi = inventoryWith("vaapi", "/dev/dri/renderD128", [
        ["decode.vaapi", "hevc/yuv420p"],
        ["scale.vaapi", "8>8"],
        ["move.vaapi>cpu", "nv12"],
      ]);

      const hevc8 = video({ codec: "hevc", pixelFormat: "yuv420p", bitDepth: 8 });
      const qsvPlan = yield* planWith(hevc8, { hdr: false }, qsv);
      const vaapiPlan = yield* planWith(hevc8, { hdr: false }, vaapi);

      assert.strictEqual(qsvPlan.domain, "qsv");
      assert.deepStrictEqual(qsvPlan.preScaleFilters, ["hwmap", "format=qsv"]);
      assert.deepStrictEqual(qsvPlan.scaleAndDownload(320, null), [
        "vpp_qsv=w=320:h=180:format=nv12",
        "hwdownload",
        "format=nv12",
      ]);

      assert.strictEqual(vaapiPlan.domain, "vaapi");
      assert.deepStrictEqual(vaapiPlan.scaleAndDownload(320, null), [
        "scale_vaapi=w=320:h=-2:format=nv12",
        "hwdownload",
        "format=nv12",
      ]);
    }),
  );

  it.effect("preserves HDR and full-range source colour in QSV background scaling", () =>
    Effect.gen(function* () {
      const qsv = inventoryWith("qsv", "/dev/dri/renderD128", [
        ["decode.qsv", "hevc/yuv420p10le"],
        ["scale.qsv", "10>10"],
        ["move.qsv>cpu", "p010le"],
        ["decode.qsv", "h264/yuv420p"],
        ["scale.qsv", "8>8"],
        ["move.qsv>cpu", "nv12"],
      ]);

      const hdr10 = video({
        codec: "hevc",
        pixelFormat: "yuv420p10le",
        bitDepth: 10,
        dynamicRange: "hdr10",
        colour: {
          matrix: "bt2020nc",
          primaries: "bt2020",
          transfer: "smpte2084",
          range: "limited",
        },
      });

      const fullRangeSdr = video({
        codec: "h264",
        pixelFormat: "yuv420p",
        bitDepth: 8,
        colour: { matrix: "bt709", primaries: "bt709", transfer: "bt709", range: "full" },
      });

      const hdrPlan = yield* planWith(hdr10, { hdr: true }, qsv);
      const fullPlan = yield* planWith(fullRangeSdr, { hdr: false }, qsv);

      assert.deepStrictEqual(hdrPlan.scaleAndDownload(320, null), [
        "vpp_qsv=w=320:h=180:format=p010:out_color_matrix=bt2020nc:out_color_primaries=bt2020:out_color_transfer=smpte2084",
        "hwdownload",
        "format=p010le",
      ]);

      assert.deepStrictEqual(fullPlan.scaleAndDownload(320, null), [
        "vpp_qsv=w=320:h=180:format=nv12:out_range=full",
        "hwdownload",
        "format=nv12",
      ]);
    }),
  );
});
