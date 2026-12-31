/** Files and folders the photo tests lay out, and what they find in them. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

export const makeFolder = async (...parts: ReadonlyArray<string>): Promise<void> => {
  await mkdir(join(...parts), { recursive: true });
};

/** Writes a file, and the folders on the way to it. */
export const writeText = async (path: string, text = ""): Promise<void> => {
  await makeFolder(dirname(path));
  await writeFile(path, text);
};

/** Writes a file of `size` bytes, a count that goes up every four, and answers them. */
export const writeNumbered = async (path: string, size: number): Promise<Buffer> => {
  const numbers = Uint32Array.from({ length: Math.ceil(size / 4) }, (_, n) => n);
  const bytes = Buffer.from(numbers.buffer, 0, size);

  await makeFolder(dirname(path));
  await writeFile(path, bytes);

  return bytes;
};

/** Writes a file of `size` zeros. */
export const writeZeros = async (path: string, size: number): Promise<void> => {
  await writeText(path);
  await truncate(path, size);
};

/** Writes a shell script anyone may run. */
export const writeScript = async (path: string, script: string): Promise<void> => {
  await writeFile(path, script);
  await chmod(path, 0o755);
};

/** Sets who may read, write, and enter a file or folder. */
export const setMode = (path: string, mode: number): Promise<void> => chmod(path, mode);

export const copyOver = async (from: string, to: string): Promise<void> => {
  await writeFile(to, await readFile(from));
};

export const bytesOf = (path: string): Promise<Buffer> => readFile(path);

export const moveTo = (from: string, to: string): Promise<void> => rename(from, to);

export const remove = (path: string): Promise<void> => rm(path, { recursive: true });

/** Where a path leads, through every link. */
export const whereIs = (path: string): Promise<string> => realpath(path);

/** Makes a named pipe, which holds up whoever opens it to read until someone writes to it. */
export const makePipe = async (path: string): Promise<void> => {
  await promisify(execFile)("mkfifo", [path]);
};

/** Lets go of whoever waits to read the pipe at `path`. */
export const releasePipe = async (path: string): Promise<void> => {
  await (await open(path, "r+")).close();
};

export const linkTo = (target: string, path: string): Promise<void> => symlink(target, path);

export const sizeAndTime = async (
  path: string,
): Promise<{ readonly size: number; readonly mtimeMs: number }> => {
  const { size, mtimeMs } = await stat(path);

  return { size, mtimeMs };
};

export const setTime = (path: string, mtimeMs: number): Promise<void> =>
  utimes(path, mtimeMs / 1000, mtimeMs / 1000);

/** How many files under `folder` this process has open now, as Linux tells. */
export const openIn = async (folder: string): Promise<number> => {
  const handles = await readdir("/proc/self/fd");

  const places = await Promise.all(
    handles.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => "")),
  );

  return places.filter((place) => place.startsWith(folder)).length;
};

/** The names in a folder in order; none for one that is not there. */
export const namesIn = async (...parts: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  try {
    return (await readdir(join(...parts))).toSorted((left, right) => (left < right ? -1 : 1));
  } catch {
    return [];
  }
};

/** Writes a file, and the folders on the way to it. */
export const writeBytes = async (path: string, bytes: Uint8Array): Promise<void> => {
  await makeFolder(dirname(path));
  await writeFile(path, bytes);
};

export const readBytes = (path: string): Promise<Uint8Array> => readFile(path);

/** The SHA-256 of a file of any size, in lower-case hex. */
export const hashOf = async (path: string): Promise<string> => {
  const hash = createHash("sha256");

  await pipeline((await open(path)).createReadStream(), hash);

  return hash.digest("hex");
};

/** How many bytes the disk of `folder` has free. */
export const freeIn = async (folder: string): Promise<number> => {
  const { bavail, bsize } = await statfs(folder);

  return bavail * bsize;
};

/** How many bytes of memory a process has, as Linux tells. */
export const memoryOf = async (pid: number): Promise<number> => {
  const status = await readFile(`/proc/${String(pid)}/status`, "utf8");

  return Number(/^VmRSS:\s+(\d+) kB$/mu.exec(status)?.[1]) * 1024;
};
