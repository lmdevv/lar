/**
 * A file opened once, so that what is checked of it and what is read of it are one file, whatever its
 * path leads to meanwhile. This Effect-free leaf may reject; its Effect callers translate that.
 */
import { constants } from "node:fs";
import { type FileHandle, open, readlink, realpath } from "node:fs/promises";

import { isWithin } from "../music/platform/node-files.ts";

/** What an open file is now. */
interface FileState {
  readonly isFile: boolean;
  readonly size: number;
  readonly mtimeMs: number;
}

/** An open file. */
export interface OpenedFile {
  /**
   * Whether it really is in `folder`, whatever links led to either and however they are typed, on a
   * disk that ignores case too.
   */
  readonly isIn: (folder: string) => Promise<boolean>;
  /**
   * A path that opens this same file again, from its start, in this process and in those it runs. It
   * ends with the handle.
   */
  readonly path: string;
  readonly state: () => Promise<FileState>;
  readonly close: () => Promise<void>;
}

const onLinux = process.platform === "linux";

/** Opens a file only to name it, which takes no right to read it. Node lists no name for the flag. */
const O_PATH = 0o10000000;

const openedAs = (handle: FileHandle): string =>
  `/proc/${String(process.pid)}/fd/${String(handle.fd)}`;

/**
 * Where the folder at `path` really is, named as an open file is, so the two compare: `realpath`
 * keeps the case a path was typed in, on a disk that ignores case.
 */
const placeOf = async (path: string): Promise<string> => {
  if (!onLinux) return realpath(path);

  const handle = await open(path, O_PATH);

  try {
    return await readlink(openedAs(handle));
  } finally {
    await handle.close();
  }
};

/** Whether opening a file failed because this process may not read it. */
export const isDenied = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && (cause.code === "EACCES" || cause.code === "EPERM");

/** Opens the file at `path` for reading, without waiting on one that is a pipe. */
export const openFile = async (path: string): Promise<OpenedFile> => {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);

  try {
    const own = openedAs(handle);

    // Only Linux names open files. Elsewhere, where Lar is only developed, the path has to do.
    const place = await (onLinux ? readlink(own) : realpath(path));

    return {
      isIn: async (folder) => isWithin(await placeOf(folder), place),
      path: onLinux ? own : place,
      state: async () => {
        const info = await handle.stat();

        return { isFile: info.isFile(), size: info.size, mtimeMs: info.mtimeMs };
      },
      close: () => handle.close(),
    };
  } catch (cause) {
    await handle.close();
    throw cause;
  }
};
