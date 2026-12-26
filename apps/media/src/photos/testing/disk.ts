/** Files and folders the photo tests lay out, and what they find in them. */
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export const makeFolder = async (...parts: ReadonlyArray<string>): Promise<void> => {
  await mkdir(join(...parts), { recursive: true });
};

/** Writes a file, and the folders on the way to it. */
export const writeText = async (path: string, text = ""): Promise<void> => {
  await makeFolder(dirname(path));
  await writeFile(path, text);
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

/** The names in a folder in order; none for one that is not there. */
export const namesIn = async (...parts: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  try {
    return (await readdir(join(...parts))).toSorted((left, right) => (left < right ? -1 : 1));
  } catch {
    return [];
  }
};
