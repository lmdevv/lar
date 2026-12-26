/**
 * How ffmpeg draws a photo: one run that decodes a picture once, and writes the preview, the
 * thumbnail, and the small picture its ThumbHash is made from. Pure: this makes ffmpeg's arguments
 * and reads what it wrote.
 */
import { rgbaToThumbHash } from "thumbhash";

import { TONE_MAP } from "../trickplay/trickplay-generator.ts";
import type { HeifColour } from "./heif-info.ts";

/** The longest side of a preview, in pixels. */
const PREVIEW_SIZE = 1440;

/** The longest side of a thumbnail, in pixels. */
const THUMB_SIZE = 400;

/** The longest side of the picture a ThumbHash is made from, the most it takes. */
const BLUR_SIZE = 100;

/**
 * The most pixels a picture may have: 2^28, which holds the 200 megapixels of the largest phones.
 * ffmpeg decodes none larger, so a file that hides its size from exiftool is refused by it.
 */
export const MAX_PIXELS = 268_435_456;

/** The filters that turn a stored picture upright, by its EXIF orientation. */
const UPRIGHT: ReadonlyMap<number, ReadonlyArray<string>> = new Map([
  [2, ["hflip"]],
  [3, ["hflip", "vflip"]],
  [4, ["vflip"]],
  [5, ["transpose=cclock_flip"]],
  [6, ["transpose=clock"]],
  [7, ["transpose=clock_flip"]],
  [8, ["transpose=cclock"]],
]);

/**
 * Puts a transparent picture on white, as a JPEG has no transparency and the colours stored under
 * it are arbitrary. Premultiplying puts it on black; around that, `negate` makes black white.
 */
const ON_WHITE = ["format=gbrap", "negate", "premultiply=inplace=1", "negate"];

/** Shrinks a picture to fit in a square of `size`, never to nothing, and never enlarges it. */
const fitIn = (size: number): string => {
  const ratio = `min(1,${String(size)}/max(iw*sar,ih))`;

  return `scale=w='max(1,round(iw*sar*${ratio}))':h='max(1,round(ih*${ratio}))',setsar=1`;
};

/** JPEG is full range and BT.601, whatever the picture was. */
const AS_JPEG = ["scale=out_color_matrix=bt601:out_range=full", "format=yuvj420p"];

/** A picture ffmpeg can decode, and what makes it upright and right in colour. */
export interface Picture {
  readonly path: string;
  /** What ffmpeg needs before the input. */
  readonly input: ReadonlyArray<string>;
  /** What more it needs to fail on the first fault in it, rather than draw what it can. */
  readonly strict: ReadonlyArray<string>;
  /** Filters before the picture is shrunk. */
  readonly before: ReadonlyArray<string>;
  /** Filters after it. */
  readonly after: ReadonlyArray<string>;
  /** Its size as stored, where `path` holds only a part of it. */
  readonly size?: { readonly width: number; readonly height: number };
}

/** Has the picture's decoder stop at a fault. A container's faults are not the picture's. */
export const STOP_AT_FAULTS = ["-err_detect:v", "explode"];

/** A still picture, turned by `orientation` alone: which tags ffmpeg turns by varies by version. */
export const stillPicture = (
  path: string,
  format: {
    readonly demuxer: string;
    readonly transparency: boolean;
    readonly stopsAtTags: boolean;
  },
  orientation: number,
): Picture => ({
  path,
  input: ["-noautorotate", "-f", format.demuxer],
  strict: format.stopsAtTags ? [] : STOP_AT_FAULTS,
  // Viewers draw every still with square pixels, whatever its density says.
  before: ["setsar=1", ...(format.transparency ? ON_WHITE : [])],
  after: UPRIGHT.get(orientation) ?? [],
});

/** The numbers of the primaries wider than those of sRGB: BT.2020, DCI-P3, and Display P3. */
const WIDE_PRIMARIES = new Set([9, 11, 12]);

/** The number of BT.2020's primaries, those of HDR. */
const BT2020 = 9;

/** The numbers of HDR's transfer functions, PQ and HLG. */
const HDR_TRANSFERS = new Set([16, 18]);

/**
 * The filters that bring a picture in `colour` to sRGB, which is what a preview without a profile
 * is shown as. HDR is mapped to what an SDR screen shows.
 */
export const toSrgb = ({ primaries, transfer }: HeifColour): ReadonlyArray<string> => {
  const wide = WIDE_PRIMARIES.has(primaries);

  if (HDR_TRANSFERS.has(transfer)) {
    const from = String(wide ? primaries : BT2020);

    return [
      "format=gbrp16le",
      `setparams=colorspace=gbr:range=pc:color_primaries=${from}:color_trc=${String(transfer)}`,
      TONE_MAP,
    ];
  }

  return wide
    ? [
        "format=gbrp",
        `zscale=pin=${String(primaries)}:tin=iec61966-2-1:min=gbr:rin=pc:p=bt709:t=iec61966-2-1:m=gbr:r=pc`,
      ]
    : [];
};

/** The files `drawArgs` has ffmpeg write into its work folder. */
export const DRAWN = {
  preview: "preview.jpg",
  thumb: "thumb.jpg",
  blur: "blur.pam",
  size: "size.txt",
};

/**
 * Writes one JPEG holding the picture and its colour profile alone. `bitexact` leaves out the
 * comment ffmpeg signs a JPEG with.
 */
const jpegArgs = (label: string, quality: number, path: string): ReadonlyArray<string> =>
  [
    ["-map", label, "-frames:v", "1", "-map_metadata", "-1"],
    ["-c:v", "mjpeg", "-threads", "1", "-q:v", String(quality), "-flags:v", "+bitexact"],
    ["-f", "mjpeg", path],
  ].flat();

/** Whether a run fails on the first fault in a picture, or draws what it can of it. */
export type Decoding = "whole" | "as-far-as-it-goes";

/**
 * One ffmpeg run that decodes `picture` once and writes `DRAWN` into `work`. `size` describes the
 * stored picture's packet, and its header says the stored width and height without decoding again.
 * Each codec gets one thread: by default ffmpeg starts one per core for each, and their stacks
 * alone would pass the run's memory limit on a server of many cores.
 */
export const drawArgs = (
  picture: Picture,
  work: (name: string) => string,
  decoding: Decoding,
): ReadonlyArray<string> => {
  const upright = [...picture.before, fitIn(PREVIEW_SIZE), ...picture.after, ...AS_JPEG];

  const graph = [
    `[0:V:0]${upright.join(",")},split[preview][rest]`,
    `[rest]${fitIn(THUMB_SIZE)},split[thumb][small]`,
    `[small]${fitIn(BLUR_SIZE)},format=rgba[blur]`,
  ].join(";");

  return [
    ["-hide_banner", "-nostdin", "-nostats", "-v", "error", "-y"],
    decoding === "whole" ? ["-xerror", ...picture.strict] : [],
    ["-threads", "1", ...picture.input, "-i", picture.path],
    ["-filter_complex_threads", "2", "-filter_complex", graph],
    jpegArgs("[preview]", 3, work(DRAWN.preview)),
    jpegArgs("[thumb]", 4, work(DRAWN.thumb)),
    [
      "-map",
      "[blur]",
      "-frames:v",
      "1",
      "-c:v",
      "pam",
      "-threads",
      "1",
      "-f",
      "image2pipe",
      work(DRAWN.blur),
    ],
    ["-map", "0:V:0", "-frames:v", "1", "-c:v", "copy", "-f", "framecrc", work(DRAWN.size)],
  ].flat();
};

/** What ffmpeg says of a JPEG's metadata it cannot read, which leaves the picture as it is. */
const METADATA_FAULT = /exif|unable to decode APP fields/iu;

/**
 * Whether ffmpeg said that a picture it drew has a fault: it exits 0 on some it finds, such as in a
 * GIF cut short. A picture whose damage still decodes, such as a run of zeros inside a JPEG, passes
 * for whole, since no tool here notices.
 */
export const saysFault = (stderr: string): boolean =>
  stderr.split("\n").some((line) => line.trim() !== "" && !METADATA_FAULT.test(line));

/** The most bytes of colour profile a preview keeps. Real ones take from 500 bytes to 600 KiB. */
const MAX_PROFILE = 1024 * 1024;

const PROFILE_NAME = "ICC_PROFILE\0";

/**
 * The JPEG ffmpeg wrote without its colour profile, when that is larger than `MAX_PROFILE`, or not
 * of the RGB a preview is in, whatever the file it was drawn from; undefined when there is nothing
 * to leave out. A profile lies in parts, each in a segment of its own before the picture.
 */
export const withoutOddProfile = (jpeg: Uint8Array): Uint8Array | undefined => {
  const bytes = Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.length);
  const [kept, parts]: [Array<Buffer>, Array<Buffer>] = [[bytes.subarray(0, 2)], []];
  let at = 2;

  // Up to the segment the picture's data follows.
  while (at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda) {
    const end = at + 2 + bytes.readUInt16BE(at + 2);
    const segment = bytes.subarray(at, end);

    if (bytes[at + 1] === 0xe2 && segment.toString("latin1", 4, 16) === PROFILE_NAME) {
      parts.push(segment.subarray(18));
    } else {
      kept.push(segment);
    }

    at = end;
  }

  if (parts.length === 0) return undefined;
  const profile = Buffer.concat(parts);

  return profile.length <= MAX_PROFILE && profile.toString("latin1", 16, 20) === "RGB "
    ? undefined
    : Buffer.concat([...kept, bytes.subarray(at)]);
};

const STORED_SIZE = /^#dimensions 0: (\d+)x(\d+)$/mu;

/** The stored picture's size in `DRAWN.size`, or undefined when ffmpeg read no picture. */
export const storedSizeOf = (
  described: string,
): { readonly width: number; readonly height: number } | undefined => {
  const size = STORED_SIZE.exec(described);

  return size === null ? undefined : { width: Number(size[1]), height: Number(size[2]) };
};

const PAM_HEADER = /^P7\nWIDTH (\d+)\nHEIGHT (\d+)\n[^]*?ENDHDR\n/u;

/** The ThumbHash of the RGBA picture in `DRAWN.blur`, or undefined when it is not whole. */
export const thumbHashOf = (pam: Uint8Array): Uint8Array | undefined => {
  const header = PAM_HEADER.exec(Buffer.from(pam.subarray(0, 200)).toString("latin1"));

  if (header === null) return undefined;
  const [text, width, height] = header;
  const pixels = pam.subarray(text.length);

  return pixels.length === Number(width) * Number(height) * 4
    ? rgbaToThumbHash(Number(width), Number(height), pixels)
    : undefined;
};
