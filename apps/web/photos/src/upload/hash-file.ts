import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { readPiece } from "./read-piece";

/** How much of a file is read at a time. */
const PIECE_BYTES = 4 * 1024 * 1024;

/** The bytes of `file` in order, a piece at a time: the next is read once the last is done with. */
async function* piecesOf(file: Blob, pieceBytes: number): AsyncGenerator<Uint8Array, void> {
  for (let start = 0; start < file.size; start += pieceBytes) {
    yield readPiece(file, start, Math.min(start + pieceBytes, file.size));
  }
}

/**
 * The SHA-256 of `file`, in lower-case hex, without the whole file ever being in memory. It is
 * worked out in JavaScript: a browser has `crypto.subtle` only at a secure address, which a server
 * at home often lacks, and that one takes a file whole.
 *
 * @throws `FileRefused` when the file cannot be read any more.
 */
export const hashFile = async (file: Blob, pieceBytes = PIECE_BYTES): Promise<string> => {
  const hash = sha256.create();

  for await (const piece of piecesOf(file, pieceBytes)) hash.update(piece);

  return bytesToHex(hash.digest());
};
