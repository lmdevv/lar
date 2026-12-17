import {
  decodeOn,
  downloadFrom,
  encodesOn,
  hevcProfile,
  NO_LEVEL,
  placeboOn,
  placeboProbes,
  placeboSdr,
  placeboTransfer,
  scaleProbes,
  scaleVariant,
  uploadTo,
} from "./video-ops-gpu.ts";
import {
  BURN_IMAGE_PROBES,
  DEINTERLACE_PROBES,
  deinterlaceVariant,
  type DomainSpec,
  drawnCanvas,
  filter,
  ImplId,
  NOTHING,
  type OpImpl,
  row,
  type Row,
  SDR_BT709,
  STRIP_DOLBY_VISION_METADATA,
  STRIP_DYNAMIC_HDR_METADATA,
  STRIP_HDR_METADATA,
  surfaceFormat,
  TAG_SDR_BT709,
  visibleCanvas,
} from "./video-ops.ts";

/** MediaTools restricts CUDA to the selected UUID, which becomes ordinal zero. */
export const NVENC: DomainSpec = {
  device: (config) => (config.cudaDevice.startsWith("GPU-") ? "0" : config.cudaDevice),
  deviceArgs: (device) => ["-init_hw_device", `cuda=cu:${device}`, "-filter_hw_device", "cu"],
  vulkanArgs: (device) => [
    "-init_hw_device",
    `cuda=cu:${device}`,
    "-init_hw_device",
    "vulkan=vk@cu",
    "-filter_hw_device",
    "vk",
  ],
  needs: ["hwaccel:cuda"],
  filterDurations: "trusted",
};

const decode = decodeOn(
  "nvenc",
  {
    input: ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda", "-hwaccel_device", "cu"],
    filters: [],
  },
  (codec) => ["hwaccel:cuda", `decodes:${codec}`],
);

const deinterlace = (name: "bwdif_cuda" | "yadif_cuda"): OpImpl<"Deinterlace"> => ({
  id: ImplId(name === "bwdif_cuda" ? "deinterlace.nvenc" : "deinterlace.nvenc.yadif"),
  op: "Deinterlace",
  on: "nvenc",
  takes: "nvenc",
  needs: () => [`filter:${name}`],
  variant: (_, frame) => deinterlaceVariant(frame),
  // With deint=interlaced, progressive frames keep the input pool. hwdownload requires
  // one pool, so use the CUDA scaler before a download or deinterlace on the CPU.
  output: (_, frame) => ({ ...frame, scan: "progressive", mixedPools: true }),
  render: () => ({
    ...NOTHING,
    filters: [filter(name, ["mode", "send_frame"], ["deint", "interlaced"])],
  }),
  probes: DEINTERLACE_PROBES,
});

const scale: OpImpl<"Scale"> = {
  id: ImplId("scale.nvenc"),
  op: "Scale",
  on: "nvenc",
  takes: "nvenc",
  needs: () => ["filter:scale_cuda"],
  variant: (op, frame) => scaleVariant(op, frame.depth),
  output: (op, frame) => ({
    ...frame,
    mixedPools: false,
    width: op.width,
    height: op.height,
    depth: op.depth,
    pixelFormat: surfaceFormat(op.depth),
  }),
  render: (op) => ({
    ...NOTHING,
    filters: [
      filter(
        "scale_cuda",
        ["w", String(op.width)],
        ["h", String(op.height)],
        ["format", surfaceFormat(op.depth)],
        ["interp_algo", "lanczos"],
        // The encoder's lookahead can hold more frames than the decoder pool at unchanged sizes.
        ["passthrough", "0"],
      ),
    ],
  }),
  probes: scaleProbes,
};

const bridgeTo = (bridge: "hwmap" | "hwupload", device: "vulkan" | "cuda") =>
  bridge === "hwmap"
    ? filter(bridge, ["derive_device", device], ["mode", "read+direct"])
    : filter(bridge, ["derive_device", device]);

// A Vulkan device can transfer images directly between GPU allocations even when it cannot
// map the CUDA allocation in place. Both paths must pass the same picture readback.
const toneMap = (bridge: "hwmap" | "hwupload"): OpImpl<"ToneMap"> => ({
  id: ImplId(bridge === "hwmap" ? "tonemap.nvenc.map" : "tonemap.nvenc.transfer"),
  op: "ToneMap",
  on: "nvenc",
  takes: "nvenc",
  needs: () => [
    "hwaccel:vulkan",
    `filter:${bridge}`,
    "filter:libplacebo",
    "filter:setparams",
    "filter:sidedata",
  ],
  variant: (_, frame) => (frame.pixelFormat === "p010le" ? placeboTransfer(frame) : undefined),
  output: (_, frame) => ({ ...frame, colour: SDR_BT709, depth: 8, pixelFormat: "nv12" }),
  render: (_, frame) => {
    return {
      ...NOTHING,
      filters: [
        ...STRIP_DYNAMIC_HDR_METADATA,
        ...(frame.colour.signal === "dovi" ? [] : STRIP_DOLBY_VISION_METADATA),
        bridgeTo(bridge, "vulkan"),
        filter("format", "vulkan"),
        placeboSdr(frame),
        filter("format", "vulkan"),
        bridgeTo(bridge, "cuda"),
        filter("format", "cuda"),
        TAG_SDR_BT709,
        ...STRIP_HDR_METADATA,
      ],
    };
  },
  probes: placeboProbes,
  transfers: { device: "vulkan", count: bridge === "hwmap" ? 0 : 2 },
});

// overlay_cuda blends an alpha plane with planar YUV. Keep the picture on the device
// through both layout conversions and upload only the scaled caption.
const burnImage: OpImpl<"BurnImage"> = {
  id: ImplId("burn-image.nvenc"),
  op: "BurnImage",
  on: "nvenc",
  takes: "nvenc",
  needs: () => ["filter:overlay_cuda", "filter:scale_cuda", "filter:scale", "filter:hwupload_cuda"],
  variant: (op, frame) =>
    frame.colour.signal === "sdr" &&
    frame.pixelFormat === "nv12" &&
    op.subtitle.frame.memory === "cpu"
      ? "bitmap/nv12"
      : undefined,
  output: (_, frame) => frame,
  render: (op, frame) => {
    const drawn = drawnCanvas(op.subtitle.codec, frame);

    return {
      ...NOTHING,
      side: {
        input: op.subtitle.input,
        stream: op.subtitle.stream,
        picture: [filter("scale_cuda", ["format", "yuv420p"])],
        calls: [
          filter("scale", String(drawn.width), String(drawn.height)),
          ...visibleCanvas(drawn, frame),
          filter("format", "yuva420p"),
          filter("hwupload_cuda"),
        ],
      },
      filters: [
        filter(
          "overlay_cuda",
          ["x", "(main_w-overlay_w)/2"],
          ["eof_action", "pass"],
          ["repeatlast", "0"],
        ),
        filter("scale_cuda", ["format", "nv12"]),
      ],
    };
  },
  probes: BURN_IMAGE_PROBES,
};

const quality = [
  "-rc",
  "vbr",
  "-preset",
  "p4",
  "-tune",
  "hq",
  "-multipass",
  "qres",
  "-spatial-aq",
  "1",
  "-aq-strength",
  "8",
  "-rc-lookahead",
  "16",
  "-forced-idr",
  "1",
];

const encode = encodesOn("nvenc", {
  h264: {
    name: "h264_nvenc",
    before: () => ["-profile:v", "high"],
    after: quality,
    level: NO_LEVEL,
  },
  hevc: {
    name: "hevc_nvenc",
    constraints: "90",
    before: (depth) => ["-profile:v", hevcProfile(depth), "-tier", "main"],
    after: quality,
    level: (level) => ["-level", String(level.idc)],
  },
  av1: {
    name: "av1_nvenc",
    before: () => [],
    after: quality,
    level: (level) => ["-level", (level.tenths / 10).toFixed(1)],
  },
});

/** Probe direct mapping, device transfers, then host staging in that order. */
export const NVIDIA_ROWS: ReadonlyArray<Row> = [
  row(decode),
  row(deinterlace("bwdif_cuda")),
  row({ ...deinterlace("yadif_cuda"), fallbackFor: ImplId("deinterlace.nvenc") }),
  row(scale),
  row(toneMap("hwmap")),
  row(toneMap("hwupload")),
  row(placeboOn("nvenc")),
  row(burnImage),
  ...encode,
  row(uploadTo("nvenc", [], undefined)),
  row(downloadFrom("nvenc")),
];
