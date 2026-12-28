import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { DISK_MARK } from "@lar-media/contracts/photos";

const run = promisify(execFile);

const FFMPEG = process.env["FFMPEG_PATH"] ?? "ffmpeg";

const TOOLS = [
  [FFMPEG, "-version"],
  ["exiftool", "-ver"],
  ["heif-dec", "--version"],
] as const;

/**
 * Whether what the media server reads photos with is installed, for the suite to skip without.
 *
 * @throws When one is missing in CI, where a skipped test would pass for one that ran.
 */
export const photoToolsAvailable = async (): Promise<boolean> => {
  const runs = await Promise.allSettled(TOOLS.map(([tool, version]) => run(tool, [version])));
  const missing = TOOLS.flatMap(([tool], n) => (runs[n]?.status === "fulfilled" ? [] : [tool]));

  if (missing.length > 0 && (process.env["CI"] ?? "") !== "") {
    throw new Error(`The photos suite needs ${missing.join(", ")}, which CI does not have here`);
  }

  return missing.length === 0;
};

const ffmpeg = async (args: ReadonlyArray<string>): Promise<void> => {
  await run(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args]);
};

/** Colours that tell one generated picture from the next. */
const COLOURS = ["0x1d4ed8", "0xf59e0b", "0x15803d", "0xbe185d", "0x7c3aed", "0x0891b2"];

const colour = (at: number): string => COLOURS[at % COLOURS.length] ?? "0x1d4ed8";

/** Draws a JPEG that fades between two colours, which `index` picks. */
export const drawPhoto = async (
  path: string,
  index: number,
  { width, height } = { width: 2400, height: 1600 },
): Promise<void> => {
  const source = `gradients=s=${width}x${height}:n=2:c0=${colour(index)}:c1=${colour(index + 2)}:seed=${index + 1}`;

  await mkdir(dirname(path), { recursive: true });
  await ffmpeg(["-f", "lavfi", "-i", source, "-frames:v", "1", "-q:v", "3", path]);
};

/** Draws a photo of `size` at `path`, and answers how many bytes the file has. */
export const putPhoto = async (
  path: string,
  index: number,
  size: Parameters<typeof drawPhoto>[2],
): Promise<number> => {
  await drawPhoto(path, index, size);

  return (await stat(path)).size;
};

/** Makes an empty folder for a library. */
export const makeFolder = async (path: string): Promise<void> => {
  await mkdir(path);
};

/**
 * Makes new empty folders for a library's files and for what the media server keeps of photos, the
 * second with the mark `diskId`.
 */
export const makeFolders = async (diskId: string) => {
  const folder = await mkdtemp(join(tmpdir(), "photos-e2e-"));
  const root = join(folder, "library");
  const photosDir = join(folder, "photos");

  await Promise.all([mkdir(root), mkdir(photosDir)]);
  await writeFile(join(photosDir, DISK_MARK), `${diskId}\n`);

  return { root, photosDir, remove: () => rm(folder, { recursive: true, force: true }) };
};

/** Makes a video of a moving test picture with a tone, at about `megabits` a second. */
export const drawVideo = async (path: string, seconds: number, megabits = 1): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=1280x720:r=30:d=${seconds},noise=alls=${megabits > 1 ? 40 : 0}:allf=t`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=330:sample_rate=48000:duration=${seconds}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "30",
    "-b:v",
    `${megabits}M`,
    "-maxrate",
    `${megabits}M`,
    "-bufsize",
    `${megabits}M`,
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    path,
  ]);
};

/**
 * Makes a short video with a tone, whose picture no browser has a decoder for: MPEG-4 Part 2, as old
 * cameras wrote. A browser plays the tone of it alone.
 */
export const drawUndrawnVideo = async (path: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30:d=4",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=330:sample_rate=48000:duration=4",
    "-c:v",
    "mpeg4",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    path,
  ]);
};

/** Writes tags, as exiftool's arguments, into the picture at `path`. */
export const tagPhoto = async (path: string, tags: ReadonlyArray<string>): Promise<void> => {
  const { stdout } = await run("exiftool", ["-config", "", "-q", ...tags, "-o", "-", path], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });

  await writeFile(path, stdout);
};

/** An iPhone's maker note that says only which Live Photo the picture belongs to. */
const makerNote = (liveId: string): Uint8Array => {
  const id = Buffer.from(`${liveId}\0`, "latin1");
  const head = Buffer.alloc(32);

  head.write("Apple iOS\0", 0, "latin1");
  head.writeUInt16BE(1, 10);
  head.write("MM", 12, "latin1");
  // One tag, 0x11, of text, which starts after this.
  head.writeUInt16BE(1, 14);
  head.writeUInt16BE(0x11, 16);
  head.writeUInt16BE(2, 18);
  head.writeUInt32BE(id.length, 20);
  head.writeUInt32BE(head.length, 24);

  return Buffer.concat([head, id]);
};

/**
 * Draws the two files of a Live Photo, which share an id of their own, and answers how many bytes
 * each has.
 *
 * @param index - Picks the photo's colours.
 * @param seconds - How long its clip is.
 */
export const putLivePhoto = async (
  { still, clip }: { readonly still: string; readonly clip: string },
  index: number,
  seconds: number,
): Promise<{ readonly still: number; readonly clip: number }> => {
  const liveId = crypto.randomUUID();
  const note = `${still}.note`;

  await Promise.all([
    drawPhoto(still, index, { width: 1600, height: 900 }),
    drawVideo(clip, seconds),
  ]);
  await writeFile(note, makerNote(liveId));
  await tagPhoto(still, [`-MakerNoteApple<=${note}`]);
  await tagPhoto(clip, [`-Keys:ContentIdentifier=${liveId}`]);
  await rm(note);

  const [{ size: stillBytes }, { size: clipBytes }] = await Promise.all([stat(still), stat(clip)]);

  return { still: stillBytes, clip: clipBytes };
};
