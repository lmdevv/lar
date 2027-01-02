import { NOT_UPLOADED } from "@lar-media/photos-core/upload-words";

import { FileRefused } from "./file-refused";

/**
 * Reads the bytes of `file` from `start` to before `end`. A browser gives none of a file that is not
 * as it was when the person picked it.
 *
 * @throws `FileRefused` when the file changed or went away since then.
 */
export const readPiece = async (
  file: Blob,
  start: number,
  end: number,
): Promise<Uint8Array<ArrayBuffer>> => {
  const bytes = await file
    .slice(start, end)
    .arrayBuffer()
    .catch(() => null);

  if (bytes?.byteLength !== end - start) throw new FileRefused(NOT_UPLOADED.gone);

  return new Uint8Array(bytes);
};
