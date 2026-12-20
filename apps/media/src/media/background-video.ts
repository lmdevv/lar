import { availableParallelism } from "node:os";

import { Effect, Option } from "effect";

import type { VideoStream } from "./media-probe.ts";
import type * as Inventory from "../playback/capability-inventory.ts";
import * as StreamSessions from "../playback/stream-sessions.ts";
import * as TranscodeCapabilities from "../playback/transcode-capabilities.ts";
import { capabilityKey, type GpuDomain, ImplId, surfaceFormat } from "../playback/video-ops.ts";
import { DOMAINS, GPU_PREFERENCE } from "../playback/video-pipeline.ts";

/** How a background video job decodes and downscales frames to CPU memory. */
export interface BackgroundDecodePlan {
  readonly domain: GpuDomain | "cpu";
  /** Arguments placed before `-i`, including hardware device initialization or CPU thread caps. */
  readonly inputPrefix: ReadonlyArray<string>;
  /** Hardware filters inserted immediately after frame-rate selection and before downscaling. */
  readonly preScaleFilters: ReadonlyArray<string>;
  /**
   * Filters that downscale on the GPU and download to CPU memory, or empty on the CPU path where
   * the caller runs its own software `scale`.
   */
  readonly scaleAndDownload: (width: number, height: number | null) => ReadonlyArray<string>;
}

/** Tuning hints for choosing GPU versus multi-threaded CPU background decoding. */
export interface BackgroundDecodeOptions {
  /** Keep 10-bit surfaces through download so CPU tone mapping receives full precision. */
  readonly hdr: boolean;
  /**
   * Skip GPU initialization overhead for short 8-bit H.264 windows at 1080p or below, where
   * multi-threaded CPU decoding finishes before a hardware context finishes starting.
   */
  readonly skipLightH264?: boolean;
}

const DECODER_INPUT: Readonly<Record<GpuDomain, ReadonlyArray<string>>> = {
  nvenc: ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda", "-hwaccel_device", "cu"],
  vaapi: ["-hwaccel", "vaapi", "-hwaccel_output_format", "vaapi", "-hwaccel_device", "va"],
  qsv: ["-hwaccel", "vaapi", "-hwaccel_output_format", "vaapi", "-hwaccel_device", "va"],
};

const PRE_SCALE: Readonly<Record<GpuDomain, ReadonlyArray<string>>> = {
  nvenc: [],
  vaapi: [],
  qsv: ["hwmap", "format=qsv"],
};

const isVerified = (inventory: Inventory.Inventory, impl: string, variant: string): boolean => {
  const entry = inventory.capabilities.get(capabilityKey(ImplId(impl), variant));

  return entry !== undefined && entry.status === "verified" && Option.isNone(entry.quarantine);
};

const surfaceName = (depth: number): "p010" | "nv12" => (depth > 8 ? "p010" : "nv12");

const qsvHeight = (
  width: number,
  height: number | null,
  source: Pick<VideoStream, "width" | "height">,
): string | null => {
  if (height !== null) return String(height);

  if (source.width > 0 && source.height > 0) {
    return String(Math.max(2, Math.floor((width * source.height) / source.width / 2) * 2));
  }

  return null;
};

/**
 * Preserves the source stream's colour space and range through `vpp_qsv`: on FFmpeg 7.1, resizing
 * converts samples to limited-range BT.709 by default while leaving the original frame tags intact.
 */
const qsvColourOptions = (
  source: Pick<VideoStream, "colour" | "pixelFormat">,
): ReadonlyArray<string> => {
  const { colour } = source;
  const full = colour?.range === "full" || (source.pixelFormat ?? "").startsWith("yuvj");

  const stated: ReadonlyArray<readonly [string, string | undefined]> = [
    ["out_color_matrix", colour?.matrix],
    ["out_color_primaries", colour?.primaries],
    ["out_color_transfer", colour?.transfer],
  ];

  const converted = stated.some(([, value]) => value !== undefined && value !== "bt709");

  if (!converted && !full) return [];

  return [
    ...stated.flatMap(([option, value]) =>
      value === undefined || !converted ? [] : [`${option}=${value}`],
    ),
    ...(full ? ["out_range=full"] : []),
  ];
};

const gpuScaleFilter = (
  domain: GpuDomain,
  width: number,
  height: number | null,
  depth: number,
  source: Pick<VideoStream, "width" | "height" | "colour" | "pixelFormat">,
): ReadonlyArray<string> => {
  const h = height === null ? "-2" : String(height);
  const pixel = surfaceFormat(depth);
  const qsvH = qsvHeight(width, height, source);

  const qsvArgs = [
    `w=${String(width)}`,
    ...(qsvH === null ? [] : [`h=${qsvH}`]),
    `format=${surfaceName(depth)}`,
    ...qsvColourOptions(source),
  ].join(":");

  const filters: Readonly<Record<GpuDomain, ReadonlyArray<string>>> = {
    nvenc: [
      `scale_cuda=w=${String(width)}:h=${h}:format=${pixel}:passthrough=0`,
      "hwdownload",
      `format=${pixel}`,
    ],
    vaapi: [
      `scale_vaapi=w=${String(width)}:h=${h}:format=${surfaceName(depth)}`,
      "hwdownload",
      `format=${pixel}`,
    ],
    qsv: [`vpp_qsv=${qsvArgs}`, "hwdownload", `format=${pixel}`],
  };

  return filters[domain];
};

/** Bounded CPU thread count for background ffmpeg work, capped so playback stays responsive. */
const backgroundCpuThreads = () => {
  const cores = Math.max(1, availableParallelism());
  const decode = Math.min(4, Math.max(1, Math.floor(cores / 2)));

  return { decode, filter: Math.min(2, decode) } as const;
};

/** CPU fallback plan for background video decoding. */
export const cpuDecodePlan = (): BackgroundDecodePlan => {
  const threads = backgroundCpuThreads();

  return {
    domain: "cpu",
    inputPrefix: ["-threads", String(threads.decode), "-filter_threads", String(threads.filter)],
    preScaleFilters: [],
    scaleAndDownload: () => [],
  };
};

const lightH264 = (video: VideoStream): boolean =>
  video.codec === "h264" && video.bitDepth <= 8 && video.width <= 1920 && video.height <= 1080;

/**
 * Picks a verified GPU decode-and-downscale chain when one is available and no live stream is
 * actively transcoding, otherwise returns a bounded multi-threaded CPU plan.
 */
export const planBackgroundDecode = Effect.fn("BackgroundVideo.plan")(function* (
  video: VideoStream,
  options: BackgroundDecodeOptions,
): Effect.fn.Return<BackgroundDecodePlan> {
  if (options.skipLightH264 === true && lightH264(video)) return cpuDecodePlan();

  const sessions = yield* Effect.serviceOption(StreamSessions.Service);

  if (Option.isSome(sessions) && (yield* sessions.value.activeCount) > 0) {
    return cpuDecodePlan();
  }

  const capabilities = yield* Effect.serviceOption(TranscodeCapabilities.Service);

  if (Option.isNone(capabilities)) return cpuDecodePlan();

  const inventory = yield* capabilities.value.inventory;
  const srcDepth = video.bitDepth > 8 ? 10 : 8;
  const outDepth = options.hdr && srcDepth > 8 ? 10 : 8;
  const pixelFormat = video.pixelFormat ?? (srcDepth > 8 ? "yuv420p10le" : "yuv420p");
  const downloadFormat = surfaceFormat(outDepth);

  for (const domain of GPU_PREFERENCE) {
    const device = inventory.devices.get(domain);

    if (device?.opened !== true) continue;

    if (
      !isVerified(inventory, `decode.${domain}`, `${video.codec}/${pixelFormat}`) ||
      !isVerified(inventory, `scale.${domain}`, `${String(srcDepth)}>${String(outDepth)}`) ||
      !isVerified(inventory, `move.${domain}>cpu`, downloadFormat)
    ) {
      continue;
    }

    const spec = DOMAINS[domain];
    const node = domain === "nvenc" ? device.node.replace(/^cuda:/u, "") : device.node;

    return {
      domain,
      inputPrefix: [...spec.deviceArgs(node), ...DECODER_INPUT[domain]],
      preScaleFilters: PRE_SCALE[domain],
      scaleAndDownload: (width, height) => gpuScaleFilter(domain, width, height, outDepth, video),
    };
  }

  return cpuDecodePlan();
});
