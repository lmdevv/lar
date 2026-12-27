/**
 * Photos and videos the tests make with the real tools: a picture with a colour in each corner, so
 * a missing tile or a wrong turn shows, and files of each format that hold it.
 */
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { constants, crc32, createDeflate, deflateRawSync } from "node:zlib";

import { decodeRgba } from "../../music/testing/cover-images.ts";

const run = promisify(execFile);

const FFMPEG = process.env["FFMPEG_PATH"] ?? "ffmpeg";

const ffmpeg = async (args: ReadonlyArray<string>): Promise<void> => {
  await run(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args]);
};

const TOOLS = [
  [FFMPEG, "-version"],
  ["exiftool", "-ver"],
  ["heif-enc", "--version"],
  ["heif-dec", "--version"],
  ["heif-info", "--version"],
] as const;

/**
 * Whether the tools these files are made and read with are installed, for the tests that need them
 * to skip without.
 *
 * @throws Error when one is missing in CI, where a skipped test would pass for one that ran.
 */
export const photoToolsAvailable = async (): Promise<boolean> => {
  const runs = await Promise.allSettled(TOOLS.map(async ([tool, version]) => run(tool, [version])));
  const missing = TOOLS.flatMap(([tool], n) => (runs[n]?.status === "fulfilled" ? [] : [tool]));

  if (missing.length > 0 && (process.env["CI"] ?? "") !== "") {
    throw new Error(`The photo tests need ${missing.join(", ")}, which CI does not have here`);
  }

  return missing.length === 0;
};

/**
 * Writes tags, given as exiftool's arguments such as `-Make=Lar`, into the file at `path`. exiftool
 * gives a file it replaces its old owner, a system call the service's sandbox denies, so it prints
 * the new file here.
 */
export const tag = async (path: string, tags: ReadonlyArray<string>): Promise<void> => {
  const { stdout } = await run("exiftool", ["-config", "", "-q", ...tags, "-o", "-", path], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });

  await writeFile(path, stdout);
};

/** Runs exiftool in `folder` as anyone would, so it reads its configuration there. */
export const exiftoolIn = async (folder: string): Promise<void> => {
  await run("exiftool", ["-ver"], { cwd: folder, env: { PATH: process.env["PATH"] } });
};

/** Every tag exiftool reads in `path`, as `group:name`, but for those about the file on disk. */
export const tagsIn = async (path: string): Promise<ReadonlyArray<string>> => {
  const { stdout } = await run("exiftool", ["-config", "", "-a", "-u", "-G0:1", "-s", path]);

  return stdout
    .split("\n")
    .flatMap((line) => {
      const match = /^\[([^\]]+)\]\s+(\S+)/u.exec(line);

      return match === null ? [] : [`${match[1] ?? ""}:${match[2] ?? ""}`];
    })
    .filter((name) => !name.startsWith("File:System:") && !name.startsWith("ExifTool:"));
};

/** The corners of an upright `cornerPicture`: top left, top right, bottom left, bottom right. */
export const UPRIGHT_CORNERS = ["red", "lime", "blue", "yellow"];

const corners = (width: number, height: number): string =>
  [
    `color=red:s=${String(width)}x${String(height)}:r=10,format=gbrp`,
    ...[
      ["iw/2", "0", "lime"],
      ["0", "ih/2", "blue"],
      ["iw/2", "ih/2", "yellow"],
    ].map(
      ([x, y, colour]) =>
        `drawbox=x=${x ?? ""}:y=${y ?? ""}:w=iw/2:h=ih/2:c=${colour ?? ""}:t=fill`,
    ),
    "format=gbrp",
  ].join(",");

/** Copies the first `share` of the file at `from` to `to`, as an upload that broke off does. */
export const cutOff = async (from: string, to: string, share: number): Promise<void> => {
  const bytes = await readFile(from);

  await writeFile(to, bytes.subarray(0, Math.floor(bytes.length * share)));
};

/** Writes a picture with a colour in each corner in the format `path`'s extension names. */
export const cornerPicture = (path: string, width: number, height: number): Promise<void> =>
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    corners(width, height),
    "-frames:v",
    "1",
    "-q:v",
    "2",
    "-update",
    "1",
    path,
  ]);

/** Writes the picture at `from` as a HEIC or AVIF at `to`, with more of heif-enc's `options`. */
export const heif = async (
  from: string,
  to: string,
  options: ReadonlyArray<string> = [],
): Promise<void> => {
  await run("heif-enc", ["-q", "80", ...options, "-o", to, from]);
};

/**
 * Writes the pictures at `from` as one HEIC at `to`, whose primary picture, the one a viewer shows,
 * is the last of them.
 */
export const heifWithLastPrimary = async (
  from: ReadonlyArray<string>,
  to: string,
): Promise<void> => {
  await run("heif-enc", ["-q", "80", "-o", to, ...from]);
  const { stdout } = await run("heif-info", [to]);
  const last = [...stdout.matchAll(/^image: .*\(id=(\d+)\)/gmu)].at(-1)?.[1];
  const bytes = await readFile(to);

  // The `pitm` box holds the primary picture's id, after its version and flags.
  bytes.writeUInt16BE(Number(last), bytes.indexOf("pitm", "latin1") + 8);
  await writeFile(to, bytes);
};

/**
 * Names `brand`, of four letters, as the main one of the HEIC, AVIF, or MP4 at `path`, and writes
 * `compatible` over as many of the brands it lists.
 */
export const setBrand = async (
  path: string,
  brand: string,
  compatible: ReadonlyArray<string> = [],
): Promise<void> => {
  const bytes = await readFile(path);

  bytes.write(brand, 8, "latin1");
  bytes.write(compatible.join(""), 16, "latin1");
  await writeFile(path, bytes);
};

/** How a WebP is compressed. */
interface WebpOptions {
  readonly lossless?: boolean;
  /** Shows the picture, then a black one. */
  readonly animated?: boolean;
}

/** Writes the picture at `from` as a WebP at `to`. */
export const webp = (
  from: string,
  to: string,
  { lossless = false, animated = false }: WebpOptions = {},
): Promise<void> =>
  ffmpeg([
    "-i",
    from,
    ...(animated ? ["-vf", "tpad=stop=1:color=black"] : []),
    "-c:v",
    animated ? "libwebp_anim" : "libwebp",
    "-lossless",
    lossless ? "1" : "0",
    "-quality",
    "90",
    to,
  ]);

/** A chunk of a WebP. */
const webpChunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8);

  head.write(type, "latin1");
  head.writeUInt32LE(data.length, 4);

  return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
};

/**
 * Writes an animated WebP of `width` by `height` whose first frame is the still WebP at `from`, of
 * 320 by 240 pixels and without transparency, with its top left corner at `x`, `y`. The file says
 * it is `missing` bytes shorter than it is.
 */
export const webpWithSmallFrame = async (
  from: string,
  to: string,
  { width, height, x, y }: Readonly<Record<"width" | "height" | "x" | "y", number>>,
  missing = 0,
): Promise<void> => {
  const canvas = Buffer.alloc(10);
  const frame = Buffer.alloc(16);

  // Animated.
  canvas.writeUInt8(0x02, 0);
  canvas.writeUIntLE(width - 1, 4, 3);
  canvas.writeUIntLE(height - 1, 7, 3);
  frame.writeUIntLE(x / 2, 0, 3);
  frame.writeUIntLE(y / 2, 3, 3);
  frame.writeUIntLE(320 - 1, 6, 3);
  frame.writeUIntLE(240 - 1, 9, 3);
  frame.writeUIntLE(100, 12, 3);

  const still = await readFile(from);

  const body = Buffer.concat([
    Buffer.from("WEBP", "latin1"),
    webpChunk("VP8X", canvas),
    webpChunk("ANIM", Buffer.alloc(6)),
    webpChunk("ANMF", Buffer.concat([frame, still.subarray(12)])),
  ]);

  const file = webpChunk("RIFF", body);

  file.writeUInt32LE(body.length - missing, 4);
  await writeFile(to, file);
};

/** Ways a tile of a HEIC or AVIF breaks that leave the rest of the picture whole. */
export const TILE_FAULTS = {
  /** The end of the file, where the last tile is, never arrived. */
  "cut off": (bytes: Buffer): Buffer => bytes.subarray(0, Math.floor(bytes.length * 0.9)),
  /** The last tile's data is no video frame. */
  overwritten: (bytes: Buffer): Buffer => {
    // Where a frame of HEVC starts, after its length. AV1's has no such mark, and is smaller.
    const frame = bytes.lastIndexOf(Buffer.from([0x28, 0x01, 0xaf]));
    const kept = frame === -1 ? bytes.length - 200 : frame - 4;

    return Buffer.concat([bytes.subarray(0, kept), Buffer.alloc(bytes.length - kept, 0xff)]);
  },
  /** The last tile is of a codec the file describes nothing of. */
  "of another codec": (bytes: Buffer): Buffer => {
    const media = bytes.indexOf("mdat", "latin1");
    const [hevc, av1] = ["hvc1", "av01"].map((name) => bytes.lastIndexOf(name, media, "latin1"));

    return Buffer.concat([
      bytes.subarray(0, Math.max(hevc ?? 0, av1 ?? 0)),
      Buffer.from(av1 === -1 ? "av01" : "hvc1", "latin1"),
      bytes.subarray(Math.max(hevc ?? 0, av1 ?? 0) + 4),
    ]);
  },
} as const;

/**
 * Has the HEIC or AVIF at `path` say its colours are of `primaries`, by number, and leaves what
 * its video frames say of them as it is.
 */
export const heifSaysPrimaries = async (path: string, primaries: number): Promise<void> => {
  const bytes = await readFile(path);

  bytes.writeUInt16BE(primaries, bytes.indexOf("colrnclx", "latin1") + 8);
  await writeFile(path, bytes);
};

/**
 * Writes one second of `cornerPicture` as a video, in the container `path`'s extension names, with
 * more of ffmpeg's `input` options, such as a rotation, and `output` options.
 */
export const cornerVideo = async (
  path: string,
  options: { readonly input?: ReadonlyArray<string>; readonly output?: ReadonlyArray<string> } = {},
): Promise<void> => {
  const flat = `${path}.flat.mp4`;

  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    corners(640, 360),
    "-t",
    "1",
    "-vf",
    "scale=in_range=full:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-qp",
    "10",
    flat,
  ]);
  await ffmpeg([
    ...(options.input ?? []),
    "-i",
    flat,
    "-c",
    "copy",
    ...(options.output ?? []),
    path,
  ]);
};

/** Writes `seconds` of noise as a video that browsers play, about 2.5 MB for each second. */
export const noisyVideo = (path: string, seconds: number): Promise<void> =>
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=1280x720:r=30,noise=alls=60:allf=t,format=yuv420p",
    "-t",
    String(seconds),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-b:v",
    "20M",
    "-maxrate",
    "20M",
    "-bufsize",
    "20M",
    path,
  ]);

/** Writes a corner video in H.263, all key frames, the header of whose first picture is broken. */
export const h263WithBrokenHeader = async (path: string): Promise<void> => {
  const filters = "scale=352:288:out_color_matrix=bt601";

  await cornerVideo(path, { output: ["-c:v", "h263", "-vf", filters, "-g", "1", "-q:v", "4"] });
  const bytes = await readFile(path);

  bytes.writeUInt8(0xff, bytes.indexOf("mdat", "latin1") + 6);
  await writeFile(path, bytes);
};

/**
 * Writes half a second of plain red as a phone's HLG video, in BT.2020 whatever `primaries` and
 * `matrix` have it say.
 */
export const redHlgVideo = (
  path: string,
  { primaries = "bt2020", matrix = "bt2020nc" }: { primaries?: string; matrix?: string },
): Promise<void> =>
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=red:s=320x240:r=10,format=gbrp",
    "-t",
    "0.5",
    "-vf",
    `setparams=colorspace=gbr:color_primaries=bt709:color_trc=bt709:range=pc,zscale=t=arib-std-b67:p=bt2020:m=bt2020nc:r=tv:npl=203,format=yuv420p10le,setparams=color_primaries=${primaries}`,
    "-c:v",
    "libx265",
    "-x265-params",
    `log-level=error:colormatrix=${matrix}`,
    "-color_primaries",
    primaries,
    "-color_trc",
    "arib-std-b67",
    path,
  ]);

/** Colours in which phones and cameras write HEIF, by what zscale and heif-enc call them. */
const HEIF_COLOURS = {
  p3: { zscale: "p=smpte432:t=iec61966-2-1", nclx: [12, 13, 6] },
  pq: { zscale: "p=bt2020:t=smpte2084:npl=203", nclx: [9, 16, 9] },
  hlg: { zscale: "p=bt2020:t=arib-std-b67:npl=203", nclx: [9, 18, 9] },
} as const;

/**
 * Writes a plain picture of the sRGB `colour`, such as `0xe03020`, as a HEIC or AVIF that keeps it
 * in `space` and says so by number, without a profile.
 */
export const heifInSpace = async (
  path: string,
  space: keyof typeof HEIF_COLOURS,
  colour: string,
): Promise<void> => {
  const { zscale, nclx } = HEIF_COLOURS[space];
  const [primaries = 0, transfer = 0, matrix = 0] = nclx;

  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `color=${colour}:s=320x240,format=gbrp`,
    "-frames:v",
    "1",
    "-vf",
    `setparams=colorspace=gbr:color_primaries=bt709:color_trc=iec61966-2-1:range=pc,zscale=${zscale}:m=gbr:r=pc,format=gbrp16le,format=rgb48be`,
    `${path}.png`,
  ]);
  await heif(`${path}.png`, path, [
    ...(space === "p3" ? [] : ["-b", "10"]),
    "--colour_primaries",
    String(primaries),
    "--transfer_characteristic",
    String(transfer),
    "--matrix_coefficients",
    String(matrix),
  ]);
};

/** One chunk of a PNG. */
const chunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];

  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));

  return Buffer.concat([length, body, sum]);
};

const PNG_START = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");

/** Copies the PNG at `from` to `to`, with a comment that inflates to `mebibytes` of zeros. */
export const pngWithBomb = async (from: string, to: string, mebibytes: number): Promise<void> => {
  const size = mebibytes * 1024 * 1024;

  // A fully flushed block stands alone, so the same one repeats without deflating it again.
  const block = deflateRawSync(Buffer.alloc(1024 * 1024), {
    finishFlush: constants.Z_FULL_FLUSH,
  });

  const checksum = Buffer.alloc(4);

  // Adler-32 of that many zeros.
  checksum.writeUInt32BE((size % 65_521) * 65_536 + 1);

  const comment = Buffer.concat([
    Buffer.from("Comment\0\0\x78\x01", "latin1"),
    ...Array.from({ length: mebibytes }, () => block),
    Buffer.from([0x03, 0x00]),
    checksum,
  ]);

  const picture = await readFile(from);
  // After the signature and the header chunk, 13 bytes in 12 of its own.
  const start = PNG_START.length + 25;

  await writeFile(
    to,
    Buffer.concat([picture.subarray(0, start), chunk("zTXt", comment), picture.subarray(start)]),
  );
};

/** Bytes a pixel takes in a PNG of each kind, and how its header names the kind. */
const PNG_COLOURS = {
  grey: { bytes: 1, type: 0 },
  transparent: { bytes: 4, type: 6 },
} as const;

/**
 * Writes a PNG of `width` by `height` whose pixels are all zero, a small file that takes a decoder
 * much memory.
 */
export const hugePicture = async (
  path: string,
  width: number,
  height: number,
  colour: keyof typeof PNG_COLOURS,
): Promise<void> => {
  const { bytes, type } = PNG_COLOURS[colour];
  const row = Buffer.alloc(1 + width * bytes);
  const rows = Readable.from(Array.from({ length: height }, () => row));
  const pixels = await buffer(rows.pipe(createDeflate({ level: 1 })));
  const header = Buffer.alloc(13);

  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(type, 9);

  await writeFile(
    path,
    Buffer.concat([
      PNG_START,
      chunk("IHDR", header),
      chunk("IDAT", pixels),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
};

interface TiffEntry {
  readonly tag: number;
  readonly type: "byte" | "ascii" | "short" | "long";
  readonly values: ReadonlyArray<number>;
}

const TIFF_TYPES = {
  byte: { id: 1, size: 1 },
  ascii: { id: 2, size: 1 },
  short: { id: 3, size: 2 },
  long: { id: 4, size: 4 },
} as const;

/** One TIFF folder at `offset`, its long values right after it. Entries go in tag order. */
const tiffFolder = (offset: number, entries: ReadonlyArray<TiffEntry>, next: number): Buffer => {
  const head = Buffer.alloc(2 + entries.length * 12 + 4);
  const long: Array<Buffer> = [];
  let end = offset + head.length;

  head.writeUInt16LE(entries.length, 0);
  entries.forEach(({ tag: id, type, values }, index) => {
    const { id: typeId, size } = TIFF_TYPES[type];
    const bytes = Buffer.alloc(Math.max(4, values.length * size));

    values.forEach((value, at) => bytes.writeUIntLE(value, at * size, size));
    const at = 2 + index * 12;

    head.writeUInt16LE(id, at);
    head.writeUInt16LE(typeId, at + 2);
    head.writeUInt32LE(values.length, at + 4);

    if (bytes.length === 4) {
      bytes.copy(head, at + 8);
    } else {
      head.writeUInt32LE(end, at + 8);
      long.push(bytes);
      end += bytes.length;
    }
  });
  head.writeUInt32LE(next, head.length - 4);

  return Buffer.concat([head, ...long]);
};

const ascii = (text: string): ReadonlyArray<number> => [...Buffer.from(`${text}\0`, "latin1")];

/**
 * Writes a TIFF whose camera make is `make`, which may be longer than a JPEG holds. exiftool
 * reads it as `TIFF`.
 */
export const tiffWithMake = async (path: string, make: string): Promise<void> => {
  const header = Buffer.from("II*\0\x08\0\0\0", "latin1");

  await writeFile(
    path,
    Buffer.concat([
      header,
      tiffFolder(8, [{ tag: 0x010f, type: "ascii", values: ascii(make) }], 0),
    ]),
  );
};

/** How cameras embed a JPEG in a RAW file: as a strip of a TIFF, or as EXIF has a thumbnail. */
const RAW_LAYOUTS = {
  dng: { compression: 7, start: 0x0111, length: 0x0117, version: [1, 4, 0, 0] },
  nef: { compression: 6, start: 0x0201, length: 0x0202, version: [] },
} as const;

/**
 * Writes a RAW file as a camera lays one out: a DNG, or a NEF as Nikon's Z cameras since the Z8
 * write it, holding no sensor data that a reader needs, and `jpegs`, one embedded picture in each of
 * its folders, with EXIF `orientation`.
 */
export const rawWith = async (
  path: string,
  jpegs: ReadonlyArray<string>,
  orientation: number,
  layout: keyof typeof RAW_LAYOUTS = "dng",
): Promise<void> => {
  const { compression, start, length, version } = RAW_LAYOUTS[layout];
  const pictures = await Promise.all(jpegs.map((jpeg) => readFile(jpeg)));
  const starts: Array<number> = [];
  let end = 8;

  for (const picture of pictures) {
    starts.push(end);
    end += picture.length;
  }

  const picture = (index: number): ReadonlyArray<TiffEntry> => [
    { tag: 0x00fe, type: "long", values: [1] },
    { tag: 0x0103, type: "short", values: [compression] },
    { tag: start, type: "long", values: [starts[index] ?? 0] },
    { tag: length, type: "long", values: [pictures[index]?.length ?? 0] },
  ];

  // The first folder names the camera and holds the first picture; sub-folders hold the others.
  const children: Array<Buffer> = [];
  const childStarts: Array<number> = [];

  pictures.slice(1).forEach((_, index) => {
    const child = tiffFolder(end, picture(index + 1), 0);

    childStarts.push(end);
    children.push(child);
    end += child.length;
  });

  const first: ReadonlyArray<TiffEntry> = [
    ...(pictures.length === 0 ? [] : picture(0)),
    { tag: 0x010f, type: "ascii", values: ascii("Lar") },
    { tag: 0x0112, type: "short", values: [orientation] },
    ...(childStarts.length === 0
      ? []
      : [{ tag: 0x014a, type: "long", values: childStarts } as const]),
    ...(version.length === 0 ? [] : [{ tag: 0xc612, type: "byte", values: version } as const]),
  ];

  const header = Buffer.from("II*\0\0\0\0\0", "latin1");

  header.writeUInt32LE(end, 4);
  await writeFile(
    path,
    Buffer.concat([
      header,
      ...pictures,
      ...children,
      tiffFolder(
        end,
        first.toSorted((left, right) => left.tag - right.tag),
        0,
      ),
    ]),
  );
};

/**
 * Copies the JPEG at `from` to `to` with a colour profile of `size` bytes, whose colours are those
 * of `space`, such as `RGB `, in place of its own.
 */
export const jpegWithProfile = async (
  from: string,
  to: string,
  size: number,
  space: string,
): Promise<void> => {
  const profile = Buffer.alloc(size);

  profile.writeUInt32BE(size);
  profile.write(`mntr${space}XYZ `, 12, "latin1");
  profile.write("acsp", 36, "latin1");

  await writeFile(`${to}.icc`, profile);

  const { stdout } = await run(
    "exiftool",
    ["-config", "", "-q", "-m", `-ICC_Profile<=${to}.icc`, "-o", "-", from],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );

  await writeFile(to, stdout);
};

/** Copies the JPEG at `from` to `to` with an EXIF segment that holds no tags but noise. */
export const jpegWithBrokenExif = async (from: string, to: string): Promise<void> => {
  const picture = await readFile(from);
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.alloc(64, 0x5a)]);
  const segment = Buffer.from([0xff, 0xe1, 0, payload.length + 2]);

  await writeFile(
    to,
    Buffer.concat([picture.subarray(0, 2), segment, payload, picture.subarray(2)]),
  );
};

/** An iPhone's maker note that says only which Live Photo the picture belongs to. */
export const appleMakerNote = async (path: string, liveId: string): Promise<void> => {
  const id = ascii(liveId);
  const head = Buffer.alloc(32);

  head.write("Apple iOS\0", 0, "latin1");
  head.writeUInt16BE(1, 10);
  head.write("MM", 12, "latin1");
  head.writeUInt16BE(1, 14);
  head.writeUInt16BE(0x11, 16);
  head.writeUInt16BE(2, 18);
  head.writeUInt32BE(id.length, 20);
  head.writeUInt32BE(head.length, 24);
  await writeFile(path, Buffer.concat([head, Buffer.from(id)]));
};

/**
 * Writes a Live Photo as an iPhone saves one: a HEIC at `still` and a video of a second at `clip`,
 * which both say `liveId`. Every pair has bytes of its own.
 */
export const livePair = async (still: string, clip: string, liveId: string): Promise<void> => {
  const [picture, note] = [`${still}.jpg`, `${still}.note`];
  const taken = "2023:08:09 10:11:12";

  await Promise.all([
    cornerPicture(picture, 640, 480),
    appleMakerNote(note, liveId),
    cornerVideo(clip),
  ]);
  await tag(picture, [`-MakerNoteApple<=${note}`, `-DateTimeOriginal=${taken}`, "-Make=Apple"]);
  await tag(clip, [`-Keys:ContentIdentifier=${liveId}`, `-Keys:CreationDate=${taken}+00:00`]);
  await heif(picture, still);
  await Promise.all([rm(picture), rm(note)]);
};

const COLOURS = {
  red: [255, 0, 0],
  lime: [0, 255, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  white: [255, 255, 255],
  magenta: [255, 0, 255],
  black: [0, 0, 0],
} as const;

/** What a JPEG shows: its size, and each corner's colour, or its RGB when it is near none named. */
export const shown = async (
  path: string,
): Promise<{
  readonly width: number;
  readonly height: number;
  readonly corners: ReadonlyArray<string>;
}> => {
  const { width, height, data } = await decodeRgba(path, true);

  // A little inside, past the blur of the edges.
  const [left, right] = [Math.floor(width * 0.05), Math.ceil(width * 0.95) - 1];
  const [top, bottom] = [Math.floor(height * 0.05), Math.ceil(height * 0.95) - 1];

  const colourAt = ([x, y]: readonly [number, number]): string => {
    const rgb = [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];

    const near = Object.entries(COLOURS).find(([, colour]) =>
      colour.every((value, channel) => Math.abs(value - (rgb[channel] ?? 0)) <= 12),
    );

    return near?.[0] ?? rgb.join(",");
  };

  return {
    width,
    height,
    corners: (
      [
        [left, top],
        [right, top],
        [left, bottom],
        [right, bottom],
      ] as const
    ).map(colourAt),
  };
};

/** Tags every MP4 has, as `name=value`: its brands, and what ffmpeg calls each track and itself. */
const MP4_TAGS =
  /\.(?:(?:major_brand|minor_version|compatible_brands|language|vendor_id)=.*|handler_name=(?:Video|Sound)Handler|encoder=Lavc libx264)$/u;

/** What ffprobe says of the video at `path`, with the tags beside those every MP4 has. */
export const videoFacts = async (path: string) => {
  const { stdout } = await run(process.env["FFPROBE_PATH"] ?? "ffprobe", [
    "-v",
    "error",
    "-show_streams",
    "-show_format",
    "-of",
    "flat",
    path,
  ]);

  // Lines such as `streams.stream.0.codec_name="h264"`.
  const facts = stdout.split("\n").flatMap((line) => {
    const [name = "", value = ""] = line.split(/=(.*)/su);

    return name === "" ? [] : [{ name, value: value.replaceAll('"', "") }];
  });

  const all = (name: string) =>
    facts.filter((fact) => fact.name.endsWith(`.${name}`)).map((fact) => fact.value);

  const known = (name: string) => all(name).find((value) => value !== "unknown");
  const bytes = await readFile(path);

  return {
    codecs: all("codec_name"),
    width: Number(known("width")),
    height: Number(known("height")),
    pixels: known("pix_fmt"),
    range: known("color_range"),
    transfer: known("color_transfer"),
    tags: facts.filter(
      ({ name, value }) => name.includes(".tags.") && !MP4_TAGS.test(`${name}=${value}`),
    ),
    /** Whether a browser finds what is where before the media, and so starts at once. */
    startsWithIndex: bytes.indexOf("moov", "latin1") < bytes.indexOf("mdat", "latin1"),
  };
};

/** A hash of each stream of the video at `path` as it plays, the picture's before the sound's. */
export const playedStreams = async (path: string): Promise<ReadonlyArray<string>> => {
  const { stdout } = await run(
    process.env["FFMPEG_PATH"] ?? "ffmpeg",
    [
      ["-v", "error", "-i", path, "-map", "0:v:0", "-map", "0:a?"],
      ["-f", "streamhash", "-hash", "md5", "-"],
    ].flat(),
  );

  return stdout.trim().split("\n");
};
