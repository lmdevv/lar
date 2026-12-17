import { type Level, levelOf } from "./output-levels.ts";
import { DECODE_CLIPS, PROBE_CLIPS } from "./probe-clips.ts";
import {
  type BuildFeature,
  type Domain,
  encodeProbes,
  encodeRate,
  type FilterCall,
  type Frame,
  encodeRowId,
  encodeVariant,
  filter,
  type GpuDomain,
  hevcCodecString,
  ImplId,
  NOTHING,
  Op,
  type OpImpl,
  OUTPUT_CODECS,
  type OutputCodec,
  type ProbeCase,
  type Rendering,
  row,
  type Row,
  SDR_BT709,
  STRIP_DOLBY_VISION_METADATA,
  STRIP_DYNAMIC_HDR_METADATA,
  STRIP_DYNAMIC_METADATA,
  STRIP_HDR_METADATA,
  surfaceDepth,
  surfaceFormat,
  TAG_SDR_BT709,
  toneMapTransfer,
} from "./video-ops.ts";

/**
 * libplacebo's tone map of `frame` to SDR BT.709 in limited range, NV12, as the reference the table
 * of source colours is judged against (`colour-patches.mjs` in verify-media): ITU-R BT.2390's EETF,
 * with no peak detection or contrast recovery, so a picture maps the same in every segment and
 * after every seek, and with libplacebo's perceptual gamut mapping. It applies a Dolby Vision RPU
 * to Dolby Vision's IPT-PQ-c2 alone (`apply_dolbyvision`), the only way either ffmpeg build reads
 * profile 5; a base layer the table maps as what it is (7, 8.1, 8.4) maps as the CPU's and the
 * GPU's own tone maps map it, with its RPU left unread.
 */
export const placeboSdr = (frame: Frame): FilterCall =>
  filter(
    "libplacebo",
    ["format", "nv12"],
    ["colorspace", "bt709"],
    ["color_primaries", "bt709"],
    ["color_trc", "bt709"],
    ["range", "tv"],
    ["tonemapping", "bt.2390"],
    ["peak_detect", "0"],
    ["contrast_recovery", "0"],
    ["apply_dolbyvision", frame.colour.signal === "dovi" ? "1" : "0"],
    ["shader_cache", { file: "shaders" }],
  );

/**
 * The transfer libplacebo maps from, what changes whether it works: PQ for HDR10's kin and for
 * Dolby Vision's IPT-PQ-c2, whose RPU's reshaping is libplacebo's shader arithmetic, the same on
 * every device, so the PQ probe proves it; HLG; none for SDR.
 */
export const placeboTransfer = (frame: Frame): "pq" | "hlg" | undefined =>
  frame.colour.signal === "dovi" ? "pq" : toneMapTransfer(frame);

/** The layouts libplacebo's row takes: P010, as a GPU's surfaces download, and 10-bit planar. */
const PLACEBO_FORMATS: ReadonlySet<string | undefined> = new Set(["p010le", "yuv420p10le"]);

/**
 * CPU-staged BT.2390. The renderer binds libplacebo to Vulkan derived from this GPU.
 * The planner counts its internal upload and download in addition to moves between rows.
 */
export const placeboOn = (domain: GpuDomain): OpImpl<"ToneMap"> => ({
  id: ImplId(`tonemap.${domain}.placebo`),
  op: "ToneMap",
  on: domain,
  takes: "cpu",
  needs: () => [
    "hwaccel:vulkan",
    "filter:sidedata",
    "filter:hwupload",
    "filter:libplacebo",
    "filter:hwdownload",
    "filter:setparams",
  ],
  variant: (_, frame) =>
    PLACEBO_FORMATS.has(frame.pixelFormat) ? placeboTransfer(frame) : undefined,
  output: (_, frame) => ({ ...frame, colour: SDR_BT709, depth: 8, pixelFormat: "nv12" }),
  render: (_, frame) => ({
    ...NOTHING,
    filters: [
      ...STRIP_DYNAMIC_HDR_METADATA,
      ...(frame.colour.signal === "dovi" ? [] : STRIP_DOLBY_VISION_METADATA),
      placeboSdr(frame),
      filter("format", "nv12"),
      TAG_SDR_BT709,
      ...STRIP_HDR_METADATA,
    ],
  }),
  probes: placeboProbes,
  transfers: { device: "vulkan", count: 2 },
});

/** Codecs GPU media engines may decode; each codec and layout is still proven per device. */
const DECODED_CODECS: ReadonlySet<string> = new Set(["h264", "hevc", "av1", "vp9", "mpeg2video"]);

/** Layouts a GPU decoder may produce surfaces from. */
const DECODED_FORMATS: ReadonlySet<string> = new Set(["yuv420p", "yuvj420p", "yuv420p10le"]);

/** Depths GPU surfaces hold. */
export const SURFACE_DEPTHS: ReadonlySet<number> = new Set([8, 10]);

const decodeProbes: ReadonlyArray<ProbeCase<"Decode">> = DECODE_CLIPS.map((clip) => ({
  op: Op.Decode({ codec: PROBE_CLIPS[clip].source.codec }),
  clip,
  runs: 3,
}));

/** Scaling cases shared by the GPU backends. */
export const scaleProbes: ReadonlyArray<ProbeCase<"Scale">> = [
  { op: Op.Scale({ width: 160, height: 120, depth: 8 }), clip: "h264-8", runs: 1 },
  { op: Op.Scale({ width: 160, height: 120, depth: 8 }), clip: "hevc-10", runs: 1 },
  { op: Op.Scale({ width: 160, height: 120, depth: 10 }), clip: "hevc-10", runs: 1 },
];

/**
 * libplacebo's probes, which read the mapped picture back (`readbackVerdict`): frames from a Vulkan
 * device are proven by what they show, not only by coming out.
 */
export const placeboProbes: ReadonlyArray<ProbeCase<"ToneMap">> = [
  { op: Op.ToneMap(), clip: "hevc-pq", runs: 1, readback: "picture-bt2390" },
  { op: Op.ToneMap(), clip: "hevc-hlg", runs: 1, readback: "picture-bt2390" },
];

const moveProbes = (to: Domain): ReadonlyArray<ProbeCase<"Move">> => [
  { op: Op.Move({ to }), clip: "h264-8", runs: 1 },
  { op: Op.Move({ to }), clip: "hevc-10", runs: 1 },
];

const decodeVariant = (op: { readonly codec: string }, pixelFormat: string) =>
  DECODED_CODECS.has(op.codec) && DECODED_FORMATS.has(pixelFormat)
    ? `${op.codec}/${pixelFormat}`
    : undefined;

/** Key for a supported depth conversion on GPU surfaces. */
export const scaleVariant = (op: { readonly depth: number }, depth: number): string | undefined =>
  SURFACE_DEPTHS.has(depth) && SURFACE_DEPTHS.has(op.depth) && op.depth <= depth
    ? `${String(depth)}>${String(op.depth)}`
    : undefined;

/** A GPU decoder with `rendering`: surfaces in NV12, or P010 above 8 bits. */
export const decodeOn = (
  domain: GpuDomain,
  rendering: Pick<Rendering, "input" | "filters">,
  needs: (codec: string) => ReadonlyArray<BuildFeature>,
): OpImpl<"Decode"> => ({
  id: ImplId(`decode.${domain}`),
  op: "Decode",
  on: domain,
  takes: "cpu",
  needs: (op) => needs(op.codec),
  variant: (op, frame) => decodeVariant(op, frame.pixelFormat),
  output: (_, frame) => {
    const format = surfaceFormat(frame.depth);

    return { ...frame, memory: domain, pixelFormat: format, depth: surfaceDepth(format) };
  },
  render: () => ({ ...NOTHING, ...rendering }),
  probes: decodeProbes,
});

/**
 * Uploads CPU frames to `domain` as NV12, or P010 above 8 bits, with `options` for `hwupload`;
 * `surface`, when given, pins the uploaded frames' format for whatever comes next.
 */
export const uploadTo = (
  domain: GpuDomain,
  options: ReadonlyArray<readonly [string, string]>,
  surface: string | undefined,
): OpImpl<"Move"> => ({
  id: ImplId(`move.cpu>${domain}`),
  op: "Move",
  on: domain,
  takes: "cpu",
  needs: () => [domain === "nvenc" ? "filter:hwupload_cuda" : "filter:hwupload"],
  variant: (op, frame) => (op.to === domain ? surfaceFormat(frame.depth) : undefined),
  output: (_, frame) => {
    const format = surfaceFormat(frame.depth);

    return { ...frame, memory: domain, pixelFormat: format, depth: surfaceDepth(format) };
  },
  render: (_, frame) => ({
    ...NOTHING,
    filters: [
      filter("format", surfaceFormat(frame.depth)),
      filter(domain === "nvenc" ? "hwupload_cuda" : "hwupload", ...options),
      ...(surface === undefined ? [] : [filter("format", surface)]),
    ],
  }),
  probes: moveProbes(domain),
});

/** Downloads `domain` surfaces to CPU memory in their own layout. */
export const downloadFrom = (domain: GpuDomain): OpImpl<"Move"> => ({
  id: ImplId(`move.${domain}>cpu`),
  op: "Move",
  on: domain,
  takes: domain,
  needs: () => ["filter:hwdownload"],
  variant: (op, frame) =>
    op.to === "cpu" &&
    frame.mixedPools !== true &&
    (frame.pixelFormat === "nv12" || frame.pixelFormat === "p010le")
      ? frame.pixelFormat
      : undefined,
  output: (_, frame) => ({ ...frame, memory: "cpu" }),
  render: (_, frame) => ({
    ...NOTHING,
    filters: [filter("hwdownload"), filter("format", frame.pixelFormat)],
  }),
  probes: moveProbes("cpu"),
});

/**
 * One codec's GPU encoder: its name, the options before the bitrate for a target's depth and those
 * after it, and how it states a level the plan has.
 */
interface GpuEncoder {
  readonly name: string;
  readonly before: (depth: number) => ReadonlyArray<string>;
  readonly after: ReadonlyArray<string>;
  readonly level: (level: Level) => ReadonlyArray<string>;
  /** The HEVC constraint flags it writes, for its codec string (`hevcCodecString`). */
  readonly constraints?: string;
}

/**
 * The row of `domain`'s encoder of `codec`: a capped bitrate from surfaces of the target's depth
 * and signal, 8-bit SDR in NV12, or for HEVC, Main 10 in the source's own HDR10 or HLG from P010,
 * its HDR10 static metadata kept and any HDR10+ or Dolby Vision metadata dropped from its frames
 * (`STRIP_DYNAMIC_METADATA`), as the CPU's row does, so the stream claims no dynamic metadata it
 * does not apply whatever a build's encoder writes.
 */
const encodeOn = (
  domain: GpuDomain,
  codec: OutputCodec,
  encoder: GpuEncoder,
): OpImpl<"Encode"> => ({
  id: encodeRowId(domain, codec),
  op: "Encode",
  on: domain,
  takes: domain,
  needs: (op) =>
    op.target.colour === "sdr"
      ? [`encoder:${encoder.name}`]
      : [`encoder:${encoder.name}`, "filter:sidedata"],
  variant: (op, frame) =>
    frame.pixelFormat === surfaceFormat(op.target.depth)
      ? encodeVariant(codec, encodeRate(domain), op, frame)
      : undefined,
  output: (_, frame) => frame,
  render: (op) => ({
    ...NOTHING,
    filters: op.target.colour === "sdr" ? [] : STRIP_DYNAMIC_METADATA,
    output: [
      "-c:v",
      encoder.name,
      ...encoder.before(op.target.depth),
      ...(op.level === undefined ? [] : levelArgs(codec, op.level, encoder)),
      "-b:v",
      String(op.bitrate),
      "-maxrate",
      String(op.bitrate),
      "-bufsize",
      String(op.bitrate * 2),
      ...encoder.after,
    ],
  }),
  probes: encodeProbes(codec),
  codecString: (op) =>
    encoder.constraints === undefined ? undefined : hevcCodecString(op, encoder.constraints),
});

/** How `encoder` states the level in ffprobe's units `idc`; nothing for a level no table lists. */
const levelArgs = (codec: OutputCodec, idc: number, encoder: GpuEncoder): ReadonlyArray<string> => {
  const level = levelOf(codec, idc);

  return level === undefined ? [] : encoder.level(level);
};

/** Each of `domain`'s encoders as a row of its own. */
export const encodesOn = (
  domain: GpuDomain,
  encoders: Readonly<Record<OutputCodec, GpuEncoder>>,
): ReadonlyArray<Row> =>
  OUTPUT_CODECS.map((codec) => row(encodeOn(domain, codec, encoders[codec])));

/** HEVC's profile for an encode of `depth` bits: Main, or Main 10 for HDR. */
export const hevcProfile = (depth: number): "main" | "main10" => (depth > 8 ? "main10" : "main");

/** States no level: H.264 encodes have no level table. */
export const NO_LEVEL = (): ReadonlyArray<string> => [];
