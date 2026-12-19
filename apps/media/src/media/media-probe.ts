import { extname } from "node:path";

import {
  BITMAP_SUBTITLE_FORMATS,
  Container,
  DynamicRange,
} from "@lar-media/contracts/media-playback";
import { DolbyVision, FieldOrder, VideoColour } from "@lar-media/contracts/models/catalog";
import { Deferred, Duration, Effect, FileSystem, Option, Schema, type Types } from "effect";

import { hasLinearChapters } from "../playback/matroska-cues.ts";
import * as MediaTools from "./media-tools.ts";

/**
 * A scan probes an unchanged file again if its reader revision differs. This reader checks
 * whether chapters follow the file's timeline. It reads field order, peak frame rate, picture
 * colour, HDR static metadata, HDR10+, Dolby Vision configuration and first-picture RPU presence.
 */
export const PROBE_REVISION = 4;

/** The main video stream of a file. */
export const VideoStream = Schema.Struct({
  /** ffmpeg stream index within the file. */
  index: Schema.Int,
  /** ffmpeg codec name, such as `h264`, `hevc`, or `av1`. */
  codec: Schema.String,
  /** Codec profile as ffprobe reports it, such as `High` or `Main 10`. */
  profile: Schema.optional(Schema.String),
  /** Codec level as ffprobe reports it: 41 for H.264 4.1, 153 for HEVC 5.1. */
  level: Schema.optional(Schema.Int),
  pixelFormat: Schema.optional(Schema.String),
  bitDepth: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
  /**
   * The most frames a second ffprobe reports for the stream (`peakFrameRateOf`), which a level an
   * encode states must hold.
   */
  frameRate: Schema.optional(Schema.Finite),
  dynamicRange: DynamicRange,
  /**
   * How the stream says its pictures are scanned: what the container says, else what the decoder
   * reads from the first pictures. Absent in a probe stored before field orders were read, which
   * the next scan replaces.
   */
  fieldOrder: Schema.optional(FieldOrder),
  /**
   * The stream's colour: transfer, primaries, matrix, range, chroma siting, and HDR10 static
   * metadata, as the first decoded picture states them, else as the container does. Absent in a
   * probe stored before colours were read, which the next scan replaces: decisions for such a
   * stream are the ones made before colours were read.
   */
  colour: Schema.optional(VideoColour),
  /**
   * HDR10+: the first picture carries SMPTE 2094-40 dynamic metadata over an HDR10 stream, which
   * `dynamicRange` names `hdr10`.
   */
  hdr10Plus: Schema.optional(Schema.Literal(true)),
  /** A Dolby Vision stream's profile, level, and base layer compatibility id. */
  dolbyVision: Schema.optional(DolbyVision),
  /**
   * Whether the first decoded picture carries a Dolby Vision RPU, which says what profile 5's
   * samples mean: absent when no picture decoded within the probe's bound (`FIRST_PICTURE`), or in
   * a probe stored before RPUs were read, and then not known, which decisions take as present. Read
   * from the first picture alone: a file whose later pictures lose it cannot be told at scan time.
   */
  dolbyVisionRpu: Schema.optional(Schema.Boolean),
});

/** The main video stream of a file. */
export interface VideoStream extends Schema.Schema.Type<typeof VideoStream> {}

/** One audio track. */
export const AudioTrack = Schema.Struct({
  index: Schema.Int,
  codec: Schema.String,
  profile: Schema.optional(Schema.String),
  channels: Schema.Int,
  channelLayout: Schema.optional(Schema.String),
  sampleRate: Schema.optional(Schema.Int),
  /** ISO 639-2 code as tagged in the file, such as `eng`. */
  language: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  default: Schema.Boolean,
  /** Where the track's last packet ends on the file's timeline, in seconds, when the file says. */
  endSeconds: Schema.optional(Schema.Finite),
});

/** One audio track. */
export interface AudioTrack extends Schema.Schema.Type<typeof AudioTrack> {}

const SubtitleKind = Schema.Literals(["text", "bitmap"]);

const EmbeddedSubtitle = Schema.Struct({
  index: Schema.Int,
  codec: Schema.String,
  kind: SubtitleKind,
  language: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  default: Schema.Boolean,
  forced: Schema.Boolean,
  hearingImpaired: Schema.Boolean,
});

interface EmbeddedSubtitle extends Schema.Schema.Type<typeof EmbeddedSubtitle> {}

const MediaChapter = Schema.Struct({
  startSeconds: Schema.Finite,
  endSeconds: Schema.Finite,
  title: Schema.optional(Schema.String),
});

interface MediaChapter extends Schema.Schema.Type<typeof MediaChapter> {}

/** What ffprobe found in a media file. */
export const MediaProbe = Schema.Struct({
  container: Container,
  /** ffprobe's `format_name`, such as `matroska,webm`. */
  formatName: Schema.String,
  /** Playable length in seconds; 0 when the container does not say. */
  durationSeconds: Schema.Finite,
  /** Timestamp of the first frame in seconds; usually 0. */
  startSeconds: Schema.Finite,
  bitRate: Schema.optional(Schema.Int),
  video: Schema.optional(VideoStream),
  audio: Schema.Array(AudioTrack),
  subtitles: Schema.Array(EmbeddedSubtitle),
  /** Chapters in start order, measured from the first frame; empty when the file has none. */
  chapters: Schema.Array(MediaChapter),
  /** Chapters may be shown in the menu but cannot supply skip intervals. */
  unsafeChapters: Schema.optional(Schema.Boolean),
});

/** What ffprobe found in a media file. */
export interface MediaProbe extends Schema.Schema.Type<typeof MediaProbe> {}

class MediaProbeInvalid extends Schema.TaggedError<
  MediaProbeInvalid,
  { readonly brand: unique symbol }
>()("MediaProbeInvalid", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Media probe invalid: ffprobe output did not describe a media file";
  }
}

const invalid = (cause: unknown) => new MediaProbeInvalid({ cause });

const Disposition = Schema.Struct({
  default: Schema.optionalKey(Schema.Int),
  forced: Schema.optionalKey(Schema.Int),
  hearing_impaired: Schema.optionalKey(Schema.Int),
  attached_pic: Schema.optionalKey(Schema.Int),
});

const Tags = Schema.Struct({
  language: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  /** Matroska's per-track length, such as `00:21:43.008000000`. */
  DURATION: Schema.optionalKey(Schema.String),
});

/**
 * One item of a stream's or a frame's side data: its type, and the fields this reader takes from
 * the mastering display, content light level, and Dolby Vision configuration items.
 */
const SideData = Schema.Struct({
  side_data_type: Schema.optionalKey(Schema.String),
  red_x: Schema.optionalKey(Schema.String),
  red_y: Schema.optionalKey(Schema.String),
  green_x: Schema.optionalKey(Schema.String),
  green_y: Schema.optionalKey(Schema.String),
  blue_x: Schema.optionalKey(Schema.String),
  blue_y: Schema.optionalKey(Schema.String),
  white_point_x: Schema.optionalKey(Schema.String),
  white_point_y: Schema.optionalKey(Schema.String),
  min_luminance: Schema.optionalKey(Schema.String),
  max_luminance: Schema.optionalKey(Schema.String),
  max_content: Schema.optionalKey(Schema.Int),
  max_average: Schema.optionalKey(Schema.Int),
  dv_profile: Schema.optionalKey(Schema.Int),
  dv_level: Schema.optionalKey(Schema.Int),
  dv_bl_signal_compatibility_id: Schema.optionalKey(Schema.Int),
});

type SideData = typeof SideData.Type;

/** The picture stream's first decoded picture, as `-read_intervals %+#1` reads it. */
const FfprobeFrame = Schema.Struct({
  stream_index: Schema.optionalKey(Schema.Int),
  color_transfer: Schema.optionalKey(Schema.String),
  color_primaries: Schema.optionalKey(Schema.String),
  color_space: Schema.optionalKey(Schema.String),
  color_range: Schema.optionalKey(Schema.String),
  side_data_list: Schema.optionalKey(Schema.Array(SideData)),
});

type FfprobeFrame = typeof FfprobeFrame.Type;

const FfprobeStream = Schema.Struct({
  index: Schema.Int,
  codec_type: Schema.optionalKey(Schema.String),
  codec_name: Schema.optionalKey(Schema.String),
  profile: Schema.optionalKey(Schema.String),
  level: Schema.optionalKey(Schema.Int),
  pix_fmt: Schema.optionalKey(Schema.String),
  bits_per_raw_sample: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Int),
  height: Schema.optionalKey(Schema.Int),
  avg_frame_rate: Schema.optionalKey(Schema.String),
  r_frame_rate: Schema.optionalKey(Schema.String),
  color_transfer: Schema.optionalKey(Schema.String),
  color_primaries: Schema.optionalKey(Schema.String),
  color_space: Schema.optionalKey(Schema.String),
  color_range: Schema.optionalKey(Schema.String),
  chroma_location: Schema.optionalKey(Schema.String),
  field_order: Schema.optionalKey(Schema.String),
  side_data_list: Schema.optionalKey(Schema.Array(SideData)),
  channels: Schema.optionalKey(Schema.Int),
  channel_layout: Schema.optionalKey(Schema.String),
  sample_rate: Schema.optionalKey(Schema.String),
  disposition: Schema.optionalKey(Disposition),
  tags: Schema.optionalKey(Tags),
  start_time: Schema.optionalKey(Schema.String),
  duration: Schema.optionalKey(Schema.String),
});

type FfprobeStream = typeof FfprobeStream.Type;

const FfprobeChapter = Schema.Struct({
  start_time: Schema.optionalKey(Schema.String),
  end_time: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

type FfprobeChapter = typeof FfprobeChapter.Type;

const FfprobeOutput = Schema.Struct({
  format: Schema.Struct({
    format_name: Schema.String,
    duration: Schema.optionalKey(Schema.String),
    start_time: Schema.optionalKey(Schema.String),
    bit_rate: Schema.optionalKey(Schema.String),
  }),
  streams: Schema.Array(FfprobeStream),
  chapters: Schema.optionalKey(Schema.Array(FfprobeChapter)),
  frames: Schema.optionalKey(Schema.Array(FfprobeFrame)),
});

type FfprobeOutput = typeof FfprobeOutput.Type;

const decodeFfprobeOutput = Schema.decodeUnknownEffect(Schema.fromJsonString(FfprobeOutput));

/** The frames a picture run reads. */
const FfprobeFrames = Schema.Struct({ frames: Schema.optionalKey(Schema.Array(FfprobeFrame)) });

const decodeFfprobeFrames = Schema.decodeUnknownEffect(Schema.fromJsonString(FfprobeFrames));

const finiteOr = (text: string | undefined, fallback: number): number => {
  const value = text === undefined ? Number.NaN : Number(text);

  return Number.isFinite(value) ? value : fallback;
};

const frameRateOf = (rate: string | undefined): number | undefined => {
  const [numerator = "", denominator = "1"] = (rate ?? "").split("/");
  const value = Number(numerator) / Number(denominator);

  return Number.isFinite(value) && value > 0 ? value : undefined;
};

/** A base rate this fast beside an average this slow counts a timestamp clock, not pictures. */
const CLOCK_RATE = { base: 210, average: 70 } as const;

/** No picture rate in use is faster; a base rate above it counts a timestamp clock at any average. */
const FASTEST_PICTURE_RATE = 240;

/**
 * The most frames a second ffprobe reports for `stream`: the larger of its average
 * (`avg_frame_rate`) and its base rate (`r_frame_rate`, the rate it finds the first pictures'
 * timestamps spaced at, which ffmpeg also gives the encoder). A variable-rate file averages under
 * its fast stretches: one with 4 s at 60 fps then 12 s at 15 fps averages 26.25, with a base rate
 * of 60. Neither reads a fast stretch that starts later (15 fps then 60 reads 15 and 26.25; in
 * Matroska the average repeats the base rate), so such a file is held to its slower rate. A
 * constant-rate stream reports the same rate twice. A base rate that counts a timestamp clock, as
 * 1000 or 2000 for jittered timestamps, leaves the average.
 */
const peakFrameRateOf = (stream: FfprobeStream): number | undefined => {
  const average = frameRateOf(stream.avg_frame_rate);
  const base = frameRateOf(stream.r_frame_rate);

  if (average === undefined || base === undefined) return average ?? base;

  const clock =
    base > FASTEST_PICTURE_RATE || (base > CLOCK_RATE.base && average < CLOCK_RATE.average);

  return clock ? average : Math.max(average, base);
};

const bitDepthOf = (stream: FfprobeStream): number => {
  const raw = finiteOr(stream.bits_per_raw_sample, 0);

  if (raw > 0) return raw;
  const match = /p(\d{2})(?:le|be)$/.exec(stream.pix_fmt ?? "");

  return match?.[1] === undefined ? 8 : Number(match[1]);
};

/** Side data items of `type`, matched as ffprobe names them, in any case. */
const ofKind = (items: ReadonlyArray<SideData>, type: string): SideData | undefined =>
  items.find((item) => (item.side_data_type ?? "").toLowerCase().includes(type));

/** Whether the first picture carries a Dolby Vision RPU, raw or as the metadata parsed from it. */
const carriesRpu = (frame: FfprobeFrame | undefined): boolean =>
  ofKind(frame?.side_data_list ?? [], "dolby vision") !== undefined;

/**
 * The stream's dynamic range: Dolby Vision for a configuration record, else by transfer. RPUs with
 * no record, as a plain `-c copy` to MP4 or MPEG-TS leaves them, make no claim to enforce: the
 * stream is the range its pictures state, as every player that ignores the RPUs shows it, and its
 * RPU flag (`dolbyVisionRpu`) is all that remains of them.
 */
const dynamicRangeOf = (stream: FfprobeStream, transfer: string | undefined): DynamicRange => {
  if (ofKind(stream.side_data_list ?? [], "dovi") !== undefined) return "dolby-vision";

  if (transfer === "smpte2084") return "hdr10";

  return transfer === "arib-std-b67" ? "hlg" : "sdr";
};

/** A rational ffprobe prints as `num/den`, or a plain number. */
const rationalOf = (text: string | undefined): number | undefined => {
  const [numerator = "", denominator = "1"] = (text ?? "").split("/");
  const value = Number(numerator) / Number(denominator);

  return Number.isFinite(value) ? value : undefined;
};

/** A colour property ffprobe states, without its words for none. */
const stated = (value: string | undefined): string | undefined =>
  value === undefined || value === "unknown" || value === "reserved" ? undefined : value;

const RANGES: ReadonlyMap<string, "limited" | "full"> = new Map([
  ["tv", "limited"],
  ["mpeg", "limited"],
  ["pc", "full"],
  ["jpeg", "full"],
]);

/** A chromaticity from ffprobe's rationals, when both lie within the CIE 1931 diagram's bounds. */
const chromaticityOf = (
  x: string | undefined,
  y: string | undefined,
): { readonly x: number; readonly y: number } | undefined => {
  const [cx, cy] = [rationalOf(x), rationalOf(y)];

  return cx === undefined || cy === undefined || cx < 0 || cx > 1 || cy <= 0 || cy > 1
    ? undefined
    : { x: cx, y: cy };
};

type Mastering = NonNullable<VideoColour["mastering"]>;

/**
 * A mastering display's luminances, when they make sense (the minimum not negative and below the
 * maximum), with its primaries and white point when the item gives all four.
 */
const masteringOf = (item: SideData | undefined): Mastering | undefined => {
  const minLuminance = rationalOf(item?.min_luminance);
  const maxLuminance = rationalOf(item?.max_luminance);

  if (minLuminance === undefined || maxLuminance === undefined) return undefined;

  if (minLuminance < 0 || maxLuminance <= minLuminance) return undefined;
  const red = chromaticityOf(item?.red_x, item?.red_y);
  const green = chromaticityOf(item?.green_x, item?.green_y);
  const blue = chromaticityOf(item?.blue_x, item?.blue_y);
  const whitePoint = chromaticityOf(item?.white_point_x, item?.white_point_y);

  return red === undefined || green === undefined || blue === undefined || whitePoint === undefined
    ? { minLuminance, maxLuminance }
    : { minLuminance, maxLuminance, primaries: { red, green, blue, whitePoint } };
};

/**
 * The stream's colour, from its first decoded picture's tags and side data, which carry HEVC's
 * mastering display and content light level SEI that MP4 keeps nowhere else, and from the stream's
 * own where the picture states none: a container's tag can disagree with the bitstream (ffprobe 9
 * reports an MP4 `colr` or a Matroska tag on the stream where 7.1 reports the bitstream's), and the
 * picture is what decoders show. The JPEG-range layouts (`yuvj420p`) are full range whatever the
 * tag says.
 */
const colourOf = (stream: FfprobeStream, frame: FfprobeFrame | undefined): VideoColour => {
  const items = [...(stream.side_data_list ?? []), ...(frame?.side_data_list ?? [])];
  const mastering = masteringOf(ofKind(items, "mastering display"));
  const light = ofKind(items, "content light level");

  const range = (stream.pix_fmt ?? "").startsWith("yuvj")
    ? "full"
    : RANGES.get(stated(frame?.color_range) ?? stated(stream.color_range) ?? "");

  // The picture states its own colour; the container's tags speak only where it states none.
  const transfer = stated(frame?.color_transfer) ?? stated(stream.color_transfer);
  const primaries = stated(frame?.color_primaries) ?? stated(stream.color_primaries);
  const matrix = stated(frame?.color_space) ?? stated(stream.color_space);
  const chromaLocation = stated(stream.chroma_location);
  const colour: Types.Mutable<VideoColour> = {};

  if (transfer !== undefined) colour.transfer = transfer;

  if (primaries !== undefined) colour.primaries = primaries;

  if (matrix !== undefined) colour.matrix = matrix;

  if (range !== undefined) colour.range = range;

  if (chromaLocation !== undefined) colour.chromaLocation = chromaLocation;

  if (mastering !== undefined) colour.mastering = mastering;

  if (light?.max_content !== undefined && light.max_average !== undefined) {
    colour.contentLight = { maxCll: light.max_content, maxFall: light.max_average };
  }

  return colour;
};

/** The Dolby Vision configuration record in the stream's side data. */
const dolbyVisionOf = (stream: FfprobeStream): DolbyVision | undefined => {
  const record = ofKind(stream.side_data_list ?? [], "dovi configuration");

  return record?.dv_profile === undefined
    ? undefined
    : {
        profile: record.dv_profile,
        level: record.dv_level ?? 0,
        compatibility: record.dv_bl_signal_compatibility_id ?? 0,
      };
};

/**
 * ffprobe's field order as data, the field coded first (`tb`: top coded, bottom shown) taken as
 * the field shown first. Whether a stream is interlaced is reliable; which field comes first is
 * not: ffmpeg's encoders mark top-field-first pictures `tb`, which Matroska keeps, and H.264's
 * parser reads a bottom-field-first stream in MP4 as `tt`. Deinterlacing reads each frame's own
 * flag, which its decoder takes from the picture.
 */
const FIELD_ORDERS: ReadonlyMap<string, FieldOrder> = new Map([
  ["progressive", "progressive"],
  ["tt", "tff"],
  ["tb", "tff"],
  ["bb", "bff"],
  ["bt", "bff"],
]);

const fieldOrderOf = (stream: FfprobeStream): FieldOrder =>
  FIELD_ORDERS.get(stream.field_order ?? "") ?? "unknown";

const containerOf = (formatName: string, path: string): Container => {
  const extension = extname(path).toLowerCase();

  if (formatName.includes("matroska")) return extension === ".webm" ? "webm" : "mkv";

  if (formatName.includes("mp4") || formatName.includes("mov")) {
    return extension === ".mov" ? "mov" : "mp4";
  }

  if (formatName === "avi") return "avi";

  return formatName === "mpegts" ? "ts" : "other";
};

const flag = (value: number | undefined): boolean => value === 1;

const nonBlank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();

  return trimmed === "" || trimmed === "unknown" ? undefined : trimmed;
};

const toVideo = (
  stream: FfprobeStream,
  frame: FfprobeFrame | undefined,
): VideoStream | undefined => {
  const frameRate = peakFrameRateOf(stream);

  if (stream.width === undefined || stream.height === undefined) return undefined;
  const colour = colourOf(stream, frame);
  const dynamicRange = dynamicRangeOf(stream, colour.transfer);
  const dolbyVision = dolbyVisionOf(stream);

  const hdr10Plus =
    dynamicRange === "hdr10" && ofKind(frame?.side_data_list ?? [], "2094-40") !== undefined;

  return {
    index: stream.index,
    codec: stream.codec_name ?? "unknown",
    profile: nonBlank(stream.profile),
    level: stream.level === undefined || stream.level < 0 ? undefined : stream.level,
    pixelFormat: nonBlank(stream.pix_fmt),
    bitDepth: bitDepthOf(stream),
    width: stream.width,
    height: stream.height,
    frameRate,
    dynamicRange,
    fieldOrder: fieldOrderOf(stream),
    colour,
    hdr10Plus: hdr10Plus ? true : undefined,
    dolbyVision,
    dolbyVisionRpu: frame === undefined ? undefined : carriesRpu(frame),
  };
};

const clockSeconds = (text: string | undefined): number => {
  const parts = (text ?? "").split(":").map(Number);

  return parts.length === 3 ? parts.reduce((total, part) => total * 60 + part, 0) : Number.NaN;
};

const endOf = (stream: FfprobeStream): number | undefined => {
  // FFmpeg's Matroska DURATION tag already includes the track's start offset.
  const duration = finiteOr(stream.duration, Number.NaN);

  const end = Number.isFinite(duration)
    ? finiteOr(stream.start_time, Number.NaN) + duration
    : clockSeconds(stream.tags?.DURATION);

  return Number.isFinite(end) ? end : undefined;
};

const toAudio = (stream: FfprobeStream): AudioTrack => {
  const sampleRate = finiteOr(stream.sample_rate, 0);

  return {
    index: stream.index,
    codec: stream.codec_name ?? "unknown",
    profile: nonBlank(stream.profile),
    channels: stream.channels ?? 2,
    channelLayout: nonBlank(stream.channel_layout),
    sampleRate: sampleRate > 0 ? sampleRate : undefined,
    language: nonBlank(stream.tags?.language),
    title: nonBlank(stream.tags?.title),
    default: flag(stream.disposition?.default),
    endSeconds: endOf(stream),
  };
};

const toSubtitle = (stream: FfprobeStream): EmbeddedSubtitle => {
  const codec = stream.codec_name ?? "unknown";

  return {
    index: stream.index,
    codec,
    kind: BITMAP_SUBTITLE_FORMATS.has(codec) ? "bitmap" : "text",
    language: nonBlank(stream.tags?.language),
    title: nonBlank(stream.tags?.title),
    default: flag(stream.disposition?.default),
    forced: flag(stream.disposition?.forced),
    hearingImpaired: flag(stream.disposition?.hearing_impaired),
  };
};

/** Matroska can supply localized title tags such as TITLE-fra in place of a default name. */
const chapterTitle = (tags: FfprobeChapter["tags"]): string | undefined => {
  if (tags === undefined) return undefined;

  return (
    nonBlank(tags.title) ??
    Object.entries(tags)
      .find(
        ([key, value]) => /^title(?:[-_][a-z0-9-]+)?$/iu.test(key) && nonBlank(value) !== undefined,
      )?.[1]
      .trim()
  );
};

/**
 * The menu uses sorted chapters clipped to the file. A broken timeline is still useful there,
 * but loses the evidence to skip safely. Ignore a zero-length marker exactly at the end.
 */
const toChapters = (
  raw: ReadonlyArray<FfprobeChapter>,
  startSeconds: number,
  durationSeconds: number,
  edition: "linear" | "unverified",
): Pick<MediaProbe, "chapters" | "unsafeChapters"> => {
  const chapters: MediaChapter[] = [];
  const limit = durationSeconds > 0 ? durationSeconds : Number.POSITIVE_INFINITY;
  let unsafe = edition === "unverified";

  for (const chapter of raw) {
    const start = finiteOr(chapter.start_time, Number.NaN) - startSeconds;
    const end = finiteOr(chapter.end_time, Number.NaN) - startSeconds;

    if (start === limit && end === limit) continue;

    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      unsafe = true;
      continue;
    }

    // ffprobe prints seconds to six decimal places. Compare on the catalog's millisecond clock.
    unsafe ||=
      Math.round(start * 1000) < Math.round((chapters.at(-1)?.endSeconds ?? 0) * 1000) ||
      Math.round(end * 1000) > Math.round(limit * 1000) ||
      end <= start;

    const startInFile = Math.max(0, start);
    const endInFile = Math.min(limit, end);

    if (endInFile > startInFile) {
      chapters.push({
        startSeconds: startInFile,
        endSeconds: endInFile,
        title: chapterTitle(chapter.tags),
      });
    }
  }

  chapters.sort((left, right) => left.startSeconds - right.startSeconds);

  return unsafe ? { chapters, unsafeChapters: true } : { chapters };
};

/** ffprobe alone cannot tell whether these chapters follow the file's timeline. */
const matroskaChapterCount = (output: FfprobeOutput): number =>
  output.format.format_name.includes("matroska") ? (output.chapters?.length ?? 0) : 0;

/** One header read only for Matroska files with chapters. An unreadable edition disables skips. */
const linearEdition = Effect.fnUntraced(
  function* (path: string, count: number) {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.open(path);
    const head = yield* file.readAlloc(64 * 1024);

    return Option.isSome(head) && hasLinearChapters(head.value, count);
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

/**
 * The stream that holds the film's picture: the first video stream with a size that is not cover
 * art.
 */
const pictureStream = (output: FfprobeOutput): FfprobeStream | undefined =>
  output.streams.find(
    (stream) =>
      stream.codec_type === "video" &&
      !flag(stream.disposition?.attached_pic) &&
      stream.width !== undefined &&
      stream.height !== undefined,
  );

/** The probe of the file at `path` from ffprobe's decoded `output`. */
const probeOf = (
  output: FfprobeOutput,
  path: string,
  edition: "linear" | "unverified",
): MediaProbe => {
  const ofType = (type: string) => output.streams.filter((stream) => stream.codec_type === type);
  const picture = pictureStream(output);

  const video =
    picture === undefined
      ? undefined
      : toVideo(
          picture,
          output.frames?.find((frame) => frame.stream_index === picture.index),
        );

  const bitRate = Math.trunc(finiteOr(output.format.bit_rate, 0));
  const durationSeconds = finiteOr(output.format.duration, 0);
  const startSeconds = finiteOr(output.format.start_time, 0);

  const probe: MediaProbe = {
    container: containerOf(output.format.format_name, path),
    formatName: output.format.format_name,
    durationSeconds,
    startSeconds,
    bitRate: bitRate > 0 ? bitRate : undefined,
    video,
    audio: ofType("audio").map(toAudio),
    subtitles: ofType("subtitle").map(toSubtitle),
    ...toChapters(output.chapters ?? [], startSeconds, durationSeconds, edition),
  };

  return probe;
};

/**
 * Translates ffprobe's `-show_format -show_streams -show_chapters` JSON for the file at `path`, with
 * the picture stream's first picture (`frames`, as `FRAME_ENTRIES` reads it), into a `MediaProbe`.
 * Cover art stored as a video stream is ignored. Matroska chapters need the file's header
 * to verify the edition, so the JSON alone can only supply them for navigation.
 */
export const parseFfprobeJson = Effect.fn("MediaProbe.parse")(function* (
  json: string,
  path: string,
) {
  const output = yield* decodeFfprobeOutput(json).pipe(Effect.mapError(invalid));

  return probeOf(output, path, matroskaChapterCount(output) === 0 ? "linear" : "unverified");
});

/**
 * What the probe reads from the picture stream's first decoded picture: its colour tags, and the
 * types and values of the side data the colour needs, since HEVC carries mastering display, content
 * light level, and HDR10+ metadata in SEI messages that MP4 keeps nowhere else.
 */
const FRAME_ENTRIES = [
  "frame=stream_index,color_range,color_space,color_primaries,color_transfer",
  "frame_side_data=side_data_type,red_x,red_y,green_x,green_y,blue_x,blue_y,white_point_x,white_point_y,min_luminance,max_luminance,max_content,max_average",
].join(":");

/**
 * How far the probe reads for a first picture when the stream's first packet decodes to none, as a
 * key-frame trim's packets an edit list discards, or a cut that starts mid-group, do: up to 64
 * packets (a trim of Apple's profile 5 sample took 20, mid-group cuts 12 to 16) and 5 seconds,
 * stopping at the first picture. A picture not found within it is not known, never absent.
 */
const FIRST_PICTURE = { packets: 64, timeout: Duration.seconds(5) } as const;

/**
 * ffprobe's arguments for the frames of `V:0` in the first `packets` packets of `path`. With
 * `editList` false, an MP4's edit list is not applied: the pictures a trim hides still decode, and
 * the first is the trim's key frame, whose colour and RPU are the stream's.
 */
const pictureArgs = (path: string, packets: number, editList = true): ReadonlyArray<string> => [
  "-v",
  "error",
  ...(editList ? [] : ["-ignore_editlist", "1"]),
  "-print_format",
  "json",
  "-select_streams",
  "V:0",
  "-read_intervals",
  `%+#${String(packets)}`,
  "-show_entries",
  FRAME_ENTRIES,
  path,
];

/** What a picture run gives when the file has no picture stream to read. */
const NO_FRAMES = { frames: [] } satisfies typeof FfprobeFrames.Type;

/**
 * The first whole frame in ffprobe's JSON output so far, as its text; none until one is whole. The
 * frames arrive one by one as ffprobe decodes them.
 */
const firstFrameText = (output: string): string | undefined => {
  const list = output.indexOf('"frames"');
  const start = list < 0 ? -1 : output.indexOf("{", list);

  if (start < 0) return undefined;
  let depth = 0;
  let quoted = false;
  let escaped = false;

  for (let index = start; index < output.length; index += 1) {
    const char = output[index];

    if (escaped) {
      escaped = false;
    } else if (quoted) {
      escaped = char === "\\";
      quoted = char !== '"';
    } else if (char === '"') {
      quoted = true;
    } else if (char === "{" || char === "}") {
      depth += char === "{" ? 1 : -1;

      if (depth === 0) return output.slice(start, index + 1);
    }
  }

  return undefined;
};

/**
 * Probes the file at `path` with ffprobe: its format, streams, and chapters, and the first picture
 * of its first video stream that is not cover art (`V:0`, as `pictureStream` picks it) with its
 * `FRAME_ENTRIES`, in two runs side by side. One run cannot do both: `-read_intervals %+#1` stops
 * after the first packet of the streams a run reads, so a file whose first packet is audio would
 * give no picture, and `-select_streams` would hide the other streams. Side by side, a probe on a
 * slow mount takes as long as one run: on a source answering each read 40 ms late, 0.95 s for the
 * streams, 0.95 s for the picture, 0.95 s for both. The picture run reads the header and then
 * packets up to the stream's first, which the tools' timeout bounds for a file whose video starts
 * far in. When that packet decodes to no picture, a third run reads on to the first that does,
 * within `FIRST_PICTURE`; past it the picture is not known.
 */
export const probeFile = Effect.fn("MediaProbe.probeFile")(function* (path: string) {
  const tools = yield* MediaTools.Service;
  const pictureless = yield* Deferred.make<void>();

  const [output, first] = yield* Effect.all(
    [
      tools
        .ffprobe([
          "-v",
          "error",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          "-show_chapters",
          path,
        ])
        .pipe(
          Effect.flatMap((json) => decodeFfprobeOutput(json).pipe(Effect.mapError(invalid))),
          // A file with no picture stream would have the picture run read all of it for none.
          Effect.tap((read) =>
            pictureStream(read) === undefined
              ? Deferred.succeed(pictureless, undefined)
              : Effect.void,
          ),
        ),
      Effect.raceFirst(
        tools
          .ffprobe(pictureArgs(path, 1))
          .pipe(Effect.flatMap((json) => decodeFfprobeFrames(json).pipe(Effect.mapError(invalid)))),
        Deferred.await(pictureless).pipe(Effect.as(NO_FRAMES)),
      ),
    ],
    { concurrency: 2 },
  );

  const frames =
    (first.frames ?? []).length > 0 || pictureStream(output) === undefined
      ? (first.frames ?? [])
      : yield* tools
          .ffprobeUntil(
            pictureArgs(path, FIRST_PICTURE.packets, !output.format.format_name.includes("mov")),
            (json) => firstFrameText(json) !== undefined,
            { timeout: FIRST_PICTURE.timeout },
          )
          .pipe(
            Effect.flatMap((json) => {
              const frame = firstFrameText(json);

              return decodeFfprobeFrames(frame === undefined ? json : `{"frames":[${frame}]}`);
            }),
            Effect.map((read) => read.frames ?? []),
            Effect.orElseSucceed((): ReadonlyArray<FfprobeFrame> => []),
          );

  const chapterCount = matroskaChapterCount(output);
  const linear = chapterCount === 0 || (yield* linearEdition(path, chapterCount));

  return probeOf({ ...output, frames: frames.slice(0, 1) }, path, linear ? "linear" : "unverified");
});
