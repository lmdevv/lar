/** Why a file cannot be read that was there when the person picked it. */
export const FILE_GONE = "This file changed or is gone. Pick it again.";

/** A file cannot be uploaded as it is, however often it is tried. Its message says why. */
export class FileRefused extends Error {
  override readonly name = "FileRefused";
}
