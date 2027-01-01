/**
 * Standard 64-bit OpenSubtitles `moviehash`: the file's byte length plus the sum of its first
 * 64 KiB and last 64 KiB interpreted as little-endian unsigned 64-bit integers modulo 2^64.
 * Files smaller than 128 KiB or whose head or tail chunk is constant padding are rejected.
 */
import { Effect, FileSystem, Option } from "effect";

/** Size of each hashed window at the start and end of a media file (64 KiB). */
export const MOVIEHASH_CHUNK_BYTES = 65_536;

/** Minimum file size required to hash distinct head and tail windows (128 KiB). */
export const MOVIEHASH_MIN_BYTES = MOVIEHASH_CHUNK_BYTES * 2;

const MASK_64 = 0xffff_ffff_ffff_ffffn;

const isConstantChunk = (chunk: Uint8Array): boolean => {
  const first = chunk[0];

  if (first === undefined) return true;

  for (let i = 1; i < chunk.byteLength; i += 1) {
    if (chunk[i] !== first) return false;
  }

  return true;
};

const sumLittleEndianUint64 = (chunk: Uint8Array): bigint => {
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  let sum = 0n;

  for (let offset = 0; offset + 8 <= chunk.byteLength; offset += 8) {
    sum = (sum + view.getBigUint64(offset, true)) & MASK_64;
  }

  return sum;
};

/**
 * Computes the 16-character lowercase hex OpenSubtitles `moviehash` from a file's size and its
 * first and last 64 KiB chunks. Returns `Option.none()` when the file is smaller than 128 KiB,
 * either chunk is not exactly 64 KiB, or either chunk consists of constant padding bytes.
 */
export const computeMovieHashFromChunks = (
  fileSize: bigint,
  head: Uint8Array,
  tail: Uint8Array,
): Option.Option<string> => {
  if (
    fileSize < BigInt(MOVIEHASH_MIN_BYTES) ||
    head.byteLength !== MOVIEHASH_CHUNK_BYTES ||
    tail.byteLength !== MOVIEHASH_CHUNK_BYTES
  ) {
    return Option.none();
  }

  if (isConstantChunk(head) || isConstantChunk(tail)) {
    return Option.none();
  }

  const hash = (fileSize + sumLittleEndianUint64(head) + sumLittleEndianUint64(tail)) & MASK_64;

  return Option.some(hash.toString(16).padStart(16, "0"));
};

/**
 * Reads only the first and last 64 KiB of `path` and returns its OpenSubtitles `moviehash`, or
 * `Option.none()` when the file cannot be read, is under 128 KiB, or carries constant padding.
 */
export const computeMovieHash = Effect.fn("OpenSubtitles.computeMovieHash")(function* (
  path: string,
): Effect.fn.Return<Option.Option<string>, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;

  return yield* Effect.gen(function* () {
    const file = yield* fs.open(path);
    const info = yield* file.stat;

    if (info.type !== "File") return Option.none<string>();

    const size = BigInt(info.size);

    if (size < BigInt(MOVIEHASH_MIN_BYTES)) return Option.none<string>();

    const head = yield* file.readAlloc(MOVIEHASH_CHUNK_BYTES, { position: 0n });

    if (Option.isNone(head)) return Option.none<string>();

    const tail = yield* file.readAlloc(MOVIEHASH_CHUNK_BYTES, {
      position: size - BigInt(MOVIEHASH_CHUNK_BYTES),
    });

    if (Option.isNone(tail)) return Option.none<string>();

    return computeMovieHashFromChunks(size, head.value, tail.value);
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
});
