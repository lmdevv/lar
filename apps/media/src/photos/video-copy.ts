/**
 * How `play.mp4` is made from a photo's video: which streams a browser plays as they are, and
 * ffmpeg's arguments for the rest. The copy carries the picture and the sound, and nothing the
 * camera wrote about them.
 */
import { availableParallelism } from "node:os";

import { Duration, Schema } from "effect";

import { TONE_MAP } from "../trickplay/trickplay-generator.ts";

const Stream = Schema.Struct({
  index: Schema.Int,
  codec_type: Schema.optionalKey(Schema.String),
  codec_name: Schema.optionalKey(Schema.String),
  pix_fmt: Schema.optionalKey(Schema.String),
  avg_frame_rate: Schema.optionalKey(Schema.String),
  color_transfer: Schema.optionalKey(Schema.String),
  disposition: Schema.optionalKey(Schema.Struct({ attached_pic: Schema.optionalKey(Schema.Int) })),
});

const Description = Schema.Struct({
  streams: Schema.Array(Stream),
  format: Schema.Struct({ duration: Schema.optionalKey(Schema.FiniteFromString) }),
});

type Description = typeof Description.Type;

/** Reads what ffprobe printed for `describeArgs`. */
export const decodeDescription = Schema.decodeUnknownEffect(Schema.fromJsonString(Description));

const ENTRIES = [
  "stream=index,codec_type,codec_name,pix_fmt,avg_frame_rate,color_transfer",
  "stream_disposition=attached_pic",
  "format=duration",
].join(":");

/** ffprobe's arguments to describe the video at `path`, read by `demuxer`. */
export const describeArgs = (path: string, demuxer: string): ReadonlyArray<string> =>
  [
    ["-v", "error", "-f", demuxer],
    ["-show_entries", ENTRIES],
    ["-of", "json", path],
  ].flat();

/** Pixels of the H.264 that every browser decodes: 8 bits, 4:2:0. */
const PLAIN_PIXELS = new Set(["yuv420p", "yuvj420p"]);

/** The transfer functions of HDR video, HLG and PQ. */
const HDR_TRANSFERS = new Set(["arib-std-b67", "smpte2084"]);

/** What ffprobe calls a sound it knows no decoder of, such as a phone's spatial one. */
const NO_CODEC = new Set(["none", "unknown"]);

const MAX_FRAME_RATE = 60;

/** Whether ffprobe's `num/den` is more frames a second than a copy has. */
const isFast = (rate: string | undefined): boolean => {
  const [frames = 0, seconds = 0] = (rate ?? "").split("/").map(Number);

  return seconds > 0 && frames / seconds > MAX_FRAME_RATE + 0.5;
};

/** How a video's copy is made. */
export interface CopyPlan {
  /** Whether it encodes video, which takes one of the server's encoders. */
  readonly encodes: boolean;
  /** ffmpeg's arguments between its input and its output. */
  readonly output: ReadonlyArray<string>;
  /** Null when the file does not say. */
  readonly seconds: number | null;
}

/** Threads a copy decodes and encodes with, so that people watching keep the rest of the CPU. */
const THREADS = String(Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))));

/**
 * Fits the picture, with square pixels, into 1920x1080 or, standing, 1080x1920. ffmpeg turned it
 * upright before.
 */
const FIT = (() => {
  const width = "iw*sar";
  const share = `min(1,min(1920/max(${width},ih),1080/min(${width},ih)))`;

  return `scale=w='max(2,2*round(${width}*${share}/2))':h='max(2,2*round(ih*${share}/2))',setsar=1`;
})();

const encodeVideo = (hdr: boolean, fast: boolean): ReadonlyArray<string> => {
  const filters = [
    ...(fast ? [`fps=${String(MAX_FRAME_RATE)}`] : []),
    FIT,
    ...(hdr
      ? ["format=yuv444p10le", TONE_MAP, "scale=out_range=tv:out_color_matrix=bt709"]
      : ["scale=out_range=tv"]),
    "format=yuv420p",
  ];

  return [
    ["-vf", filters.join(",")],
    ["-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high", "-threads:v", THREADS],
    ["-crf", "21", "-maxrate", "8M", "-bufsize", "16M", "-g", "120"],
  ].flat();
};

/** How to copy the video ffprobe described, or undefined when it has no picture. */
export const planCopy = ({ streams, format }: Description): CopyPlan | undefined => {
  const video = streams.find(
    (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
  );

  if (video === undefined) return undefined;

  const audio = streams.find(
    ({ codec_type: type, codec_name: codec }) =>
      type === "audio" && codec !== undefined && !NO_CODEC.has(codec),
  );

  const hdr = HDR_TRANSFERS.has(video.color_transfer ?? "");
  const encodes = video.codec_name !== "h264" || !PLAIN_PIXELS.has(video.pix_fmt ?? "") || hdr;

  const sound =
    audio?.codec_name === "aac" ? ["copy"] : ["aac", "-b:a", "160k", "-ac", "2", "-ar", "48000"];

  return {
    encodes,
    seconds: format.duration !== undefined && format.duration > 0 ? format.duration : null,
    output: [
      ["-map", `0:${String(video.index)}`],
      audio === undefined ? [] : ["-map", `0:${String(audio.index)}`, "-c:a", ...sound],
      encodes ? encodeVideo(hdr, isFast(video.avg_frame_rate)) : ["-c:v", "copy"],
      // Cameras write what they know, such as where they are, beside the pictures too (SEI).
      ["-bsf:v", "filter_units=remove_types=6"],
      ["-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", "-write_tmcd", "0"],
      ["-fflags", "+bitexact", "-flags", "+bitexact", "-movflags", "+faststart", "-f", "mp4"],
    ].flat(),
  };
};

/** ffmpeg's arguments to write the copy of `path`, read by `demuxer`, to `target`. */
export const copyArgs = (
  { output }: CopyPlan,
  path: string,
  demuxer: string,
  target: string,
): ReadonlyArray<string> =>
  [
    ["-hide_banner", "-nostats", "-v", "error", "-y"],
    ["-threads", THREADS, "-filter_threads", "2", "-f", demuxer, "-i", path],
    output,
    [target],
  ].flat();

const LONGEST = Duration.hours(3);

/** The longest making a copy may take: ten times as long as the video plays, and ten minutes. */
export const timeFor = ({ seconds }: CopyPlan): Duration.Duration =>
  seconds === null ? LONGEST : Duration.min(LONGEST, Duration.seconds(10 * 60 + 10 * seconds));

/** About how many bytes the copy of a video of `bytes` takes, at the bit rate copies are held to. */
export const bytesFor = ({ encodes, seconds }: CopyPlan, bytes: number): number =>
  encodes ? Math.min((seconds ?? 0) * 1_100_000, Duration.toSeconds(LONGEST) * 1_100_000) : bytes;
