import { Data, Result } from "effect";

/**
 * A byte count from expo-file-system as a number. Its iOS module answers an `Int64`, which Expo
 * hands over as a BigInt although it is typed as a number, and no sum with a number survives one.
 */
export const byteCount = (value: number | bigint): number => Number(value);

/** What a file operation on the downloads folder was doing when it failed. */
export type DiskOperation =
  | "read"
  | "write"
  | "move"
  | "rename"
  | "remove"
  | "list"
  | "createFolder"
  | "excludeFromBackup";

/** A file operation on the person's downloads folder failed, such as a write to a full disk. */
export class DiskFailed extends Data.TaggedError("DiskFailed")<{
  readonly operation: DiskOperation;
  /** The file or folder, relative to the person's downloads folder, or to `downloads/`. */
  readonly path: string;
  readonly cause: unknown;
}> {}

/** The result of `run`, a file operation on the downloads folder, with what it threw as `DiskFailed`. */
export const onDisk = <A>(
  operation: DiskOperation,
  path: string,
  run: () => A,
): Result.Result<A, DiskFailed> => {
  try {
    return Result.succeed(run());
  } catch (cause) {
    return Result.fail(new DiskFailed({ operation, path, cause }));
  }
};

/** Reports how many bytes a transfer has written so far. */
type TransferProgress = (progress: { readonly bytesWritten: number | bigint }) => void;

/**
 * A transfer of one HTTP request's body to a file on this iPhone, as expo-file-system's
 * `DownloadTask` runs one. The file appears only once the whole body arrived.
 */
export interface Transfer {
  /** Resolves once the file lands; rejects when the transfer fails or is cancelled. */
  downloadAsync(): Promise<object | string | null>;
  cancel(): void;
  /** Frees the native task; the transfer is unusable after. */
  release(): void;
}

/**
 * The person's downloads folder on this iPhone (`downloads/<server>/<person>`), as the downloads
 * engine reads and writes it. Paths are relative to the folder, with `/` between names.
 */
export interface DownloadDisk {
  /** The file's text, or null when there is no file there. */
  readonly read: (path: string) => Result.Result<string | null, DiskFailed>;
  /**
   * Writes `text` over the file in place, creating the folders above it. As with a native write,
   * one cut short by a crash or a full disk leaves part of the text behind.
   */
  readonly write: (path: string, text: string) => Result.Result<void, DiskFailed>;
  /**
   * Moves a file over `to`. As expo-file-system does it, a file at `to` is deleted first, so a
   * crash between the two steps leaves neither file at `to`.
   */
  readonly move: (from: string, to: string) => Result.Result<void, DiskFailed>;
  /**
   * Renames the folder at `path`, in the person's folder, to `name` beside it in one step, which
   * needs no free space. Fails when nothing is at `path` or something already has `name`.
   */
  readonly rename: (path: string, name: string) => Result.Result<void, DiskFailed>;
  /** Deletes a file, or a folder with everything in it; nothing there is fine. */
  readonly remove: (path: string) => Result.Result<void, DiskFailed>;
  /**
   * The names in the folder at `path`, by default the person's folder, or null when it is not
   * there. A folder whose existence cannot be told fails, as one that cannot be listed does.
   */
  readonly list: (path?: string) => Result.Result<ReadonlyArray<string> | null, DiskFailed>;
  /** Creates the folder at `path` and those above it; one already there is fine. */
  readonly createFolder: (path: string) => Result.Result<void, DiskFailed>;
  /** Whether a file or folder is there. */
  readonly exists: (path: string) => boolean;
  /** The file's URI, to play or show it. */
  readonly uri: (path: string) => string;
  /**
   * Downloads a small file, a subtitle or a picture, over the file at `path`; resolves with
   * whether it landed.
   */
  readonly fetch: (url: string, path: string) => Promise<boolean>;
  /** A transfer of `url`, asked with `headers`, to the file at `path`, not started yet. */
  readonly transfer: (
    url: string,
    path: string,
    headers: Readonly<Record<string, string>>,
    onProgress: TransferProgress,
  ) => Transfer;
  /** The file's length in bytes, or null when there is no file there. */
  readonly size: (path: string) => Result.Result<number | null, DiskFailed>;
  /** Up to `length` bytes of the file from byte `offset`. */
  readonly readBytes: (
    path: string,
    offset: number,
    length: number,
  ) => Result.Result<Uint8Array, DiskFailed>;
  /**
   * Appends `length` bytes of the file `from`, read from byte `offset`, to the end of the file `to`,
   * making `to` when it is not there. Fails when the folder of `to` is gone. As with a native write,
   * one cut short by a crash leaves part of the bytes behind.
   */
  readonly append: (
    from: string,
    to: string,
    offset: number,
    length: number,
  ) => Result.Result<void, DiskFailed>;
  /** The phone's free space in bytes. */
  readonly freeBytes: () => number;
}

/**
 * The folder that holds every person's downloads folder on this iPhone, `downloads/` under the
 * documents folder, as a launch prepares it.
 */
export interface DownloadsRoot {
  /**
   * Marks `downloads/` excluded from backup, making it first. iOS leaves out of a backup
   * everything in a folder so marked, written before or after, under any name a rename gives it.
   */
  readonly excludeFromBackup: () => Result.Result<void, DiskFailed>;
  /** Each person's folder in it, as `<server>/<person>`. */
  readonly people: () => Result.Result<ReadonlyArray<string>, DiskFailed>;
  /** The person's folder at `<server>/<person>`. */
  readonly disk: (person: string) => DownloadDisk;
}
