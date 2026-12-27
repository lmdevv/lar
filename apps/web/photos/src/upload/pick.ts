import { photoKindOf } from "@lar-media/contracts/photos";

/** Some of what a person picked or dropped to upload. */
export interface PickedFiles {
  /** The photos and videos, by their names. */
  readonly files: ReadonlyArray<File>;
  /** The names of the files that are neither, or of a kind that Lar does not take. */
  readonly leftOut: ReadonlyArray<string>;
  /** The names of files and folders that could not be opened. */
  readonly unopened: ReadonlyArray<string>;
}

type Entry = Pick<FileSystemEntry, "name">;

/** Gives some of a folder's entries at each read, and none once it is through. */
interface EntryReader {
  readonly readEntries: (
    found: (entries: ReadonlyArray<Entry>) => void,
    fail: (cause: Error) => void,
  ) => void;
}

type FileEntry = Entry & Pick<FileSystemFileEntry, "file">;

type FolderEntry = Entry & { readonly createReader: () => EntryReader };

/**
 * A dropped file or folder, as a browser's drag and drop gives it: an entry, or the file itself for
 * something that no file system has.
 */
export type Dropped = File | FileEntry | FolderEntry;

/** What is found in what was dropped: a file, or the name of what does not open. */
type Found = File | { readonly unopened: string };

/** Whether a name is the system's own or hidden, such as `.DS_Store`, and is passed over unsaid. */
const isHidden = ({ name }: Entry): boolean => name.startsWith(".");

/** Sorts what was picked or found into what is uploaded and what is not. */
export const pick = (found: ReadonlyArray<Found>): PickedFiles => {
  const files: Array<File> = [];
  const leftOut: Array<string> = [];
  const unopened: Array<string> = [];

  for (const each of found) {
    if (!(each instanceof File)) unopened.push(each.unopened);
    else if (isHidden(each)) continue;
    else if (photoKindOf(each.name) === null) leftOut.push(each.name);
    else files.push(each);
  }

  return { files, leftOut, unopened };
};

/** Whether an entry of the browser's is a file or a folder, which its type alone does not say. */
export const isDropped = (entry: Entry): entry is FileEntry | FolderEntry =>
  "file" in entry || "createReader" in entry;

const isFolder = (dropped: Dropped): dropped is FolderEntry => "createReader" in dropped;

const isFile = (dropped: Dropped): dropped is File | FileEntry => !isFolder(dropped);

const openFile = (dropped: File | FileEntry): Promise<Found> =>
  dropped instanceof File
    ? Promise.resolve(dropped)
    : new Promise<File>((resolve, reject) => {
        dropped.file(resolve, reject);
      }).catch(() => ({ unopened: dropped.name }));

/**
 * How many files are opened at once. A browser may give thousands in one read of a folder, and opening
 * them all in one go would hold the page up for seconds.
 */
const OPENED_AT_ONCE = 100;

/** What each read of a folder gives, until one gives nothing. */
async function* readsOf(reader: EntryReader): AsyncGenerator<ReadonlyArray<Entry>, void> {
  const entries = await new Promise<ReadonlyArray<Entry>>((resolve, reject) => {
    reader.readEntries(resolve, reject);
  });

  if (entries.length === 0) return;

  yield entries;
  yield* readsOf(reader);
}

async function* walkFolder(
  folder: FolderEntry,
  signal: AbortSignal,
): AsyncGenerator<ReadonlyArray<Found>, void> {
  try {
    for await (const inside of readsOf(folder.createReader())) {
      yield* walk(inside.filter(isDropped), signal);
    }
  } catch {
    yield [{ unopened: folder.name }];
  }
}

async function* walk(
  dropped: ReadonlyArray<Dropped>,
  signal: AbortSignal,
): AsyncGenerator<ReadonlyArray<Found>, void> {
  const shown = dropped.filter((each) => !isHidden(each));
  const files = shown.filter(isFile);

  for (let next = 0; next < files.length; next += OPENED_AT_ONCE) {
    yield Promise.all(files.slice(next, next + OPENED_AT_ONCE).map(openFile));
  }

  for (const folder of shown.filter(isFolder)) {
    if (signal.aborted) return;

    yield* walkFolder(folder, signal);
  }
}

/**
 * Finds the files that were dropped, those in folders and the folders under them included, and gives
 * them as they are found, no more than {@link OPENED_AT_ONCE} at a time. Once `signal` ends it, it
 * opens no more folders.
 */
export async function* pickDropped(
  dropped: ReadonlyArray<Dropped>,
  signal: AbortSignal,
): AsyncGenerator<PickedFiles, void> {
  for await (const found of walk(dropped, signal)) yield pick(found);
}
