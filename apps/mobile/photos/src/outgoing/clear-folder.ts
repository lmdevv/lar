/** A folder on the phone. */
interface Folder {
  readonly exists: boolean;
  readonly delete: () => void;
}

/** Deletes a file, if iOS lets it. */
const clearFile = (file: { readonly delete: () => void }): void => {
  try {
    file.delete();
  } catch {
    // The next launch deletes it.
  }
};

/** A folder on the phone that is not the sender's alone. */
interface SharedFolder {
  readonly list: () => ReadonlyArray<{ readonly name: string; readonly delete: () => void }>;
}

/**
 * What iOS names a file that it still loads. It gives an app no say in that, nor in the folder.
 */
const PARTIAL = "CFNetworkDownload_";

/**
 * Deletes what is left of files that iOS did not load to their end, as those of an app that was
 * killed meanwhile, and nothing else in the folder. Never throws.
 */
export const clearPartial = (folder: SharedFolder): void => {
  try {
    for (const file of folder.list()) if (file.name.startsWith(PARTIAL)) clearFile(file);
  } catch {
    // There is no folder, or none that can be read.
  }
};

/**
 * Deletes a folder of files on their way out, if it is there. Never throws: what iOS does not delete
 * is tried again at the next launch, and the app goes on meanwhile.
 */
export const clearFolder = (folder: Folder): void => {
  try {
    if (folder.exists) folder.delete();
  } catch {
    // The next launch deletes it.
  }
};
