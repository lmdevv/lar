/**
 * Computes the standard 64-bit OpenSubtitles `moviehash` (file size plus the unsigned 64-bit
 * little-endian sum of the first 64 KiB and last 64 KiB of the media file, formatted as 16
 * lowercase hex digits). Only reads 128 KiB regardless of media file size.
 */
import { Effect, FileSystem, Option, type Scope } from "effect";

/** Number of bytes summed from both the head and the tail of the file (64 KiB). */
export const MOVIEHASH_CHUNK_BYTES = 65_536;

const UINT64_MASK = 0xffffffffffffffffn;

const sumLittleEndianUint64 = (bytes: Uint8Array): bigint => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let total = 0n;

  for (let offset = 0; offset + 8 <= bytes.byteLength; offset += 8) {
    total = (total + view.getBigUint64(offset, true)) & UINT64_MASK;
  }

  return total;
};

/**
 * Pure OpenSubtitles `moviehash` calculation from file size and its first and last 64 KiB chunks.
 * Returns `undefined` when either chunk is shorter than `MOVIEHASH_CHUNK_BYTES` or `fileSize` is
 * smaller than `MOVIEHASH_CHUNK_BYTES`.
 */
export const computeMovieHashFromBuffers = (
  fileSize: bigint,
  head: Uint8Array,
  tail: Uint8Array,
): string | undefined => {
  if (
    fileSize < BigInt(MOVIEHASH_CHUNK_BYTES) ||
    head.byteLength < MOVIEHASH_CHUNK_BYTES ||
    tail.byteLength < MOVIEHASH_CHUNK_BYTES
  ) {
    return undefined;
  }

  const headSlice =
    head.byteLength === MOVIEHASH_CHUNK_BYTES ? head : head.subarray(0, MOVIEHASH_CHUNK_BYTES);

  const tailSlice =
    tail.byteLength === MOVIEHASH_CHUNK_BYTES
      ? tail
      : tail.subarray(tail.byteLength - MOVIEHASH_CHUNK_BYTES);

  const hash =
    (fileSize + sumLittleEndianUint64(headSlice) + sumLittleEndianUint64(tailSlice)) & UINT64_MASK;

  return hash.toString(16).padStart(16, "0");
};

const readExact = (
  file: FileSystem.File,
  position: bigint,
  length: number,
): Effect.Effect<Option.Option<Uint8Array>> =>
  Effect.gen(function* () {
    const buffer = new Uint8Array(length);
    let filled = 0;

    while (filled < length) {
      const chunk = yield* file
        .readAlloc(length - filled, { position: position + BigInt(filled) })
        .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));

      if (Option.isNone(chunk) || chunk.value.byteLength === 0) return Option.none();

      buffer.set(chunk.value, filled);
      filled += chunk.value.byteLength;
    }

    return Option.some(buffer);
  });

/**
 * Computes the OpenSubtitles `moviehash` for the regular file at `filePath`. Returns `Option.none`
 * when the file is smaller than 64 KiB or cannot be read.
 */
export const computeMovieHash = Effect.fn("Subtitles.computeMovieHash")(function* (
  filePath: string,
): Effect.fn.Return<Option.Option<string>, never, FileSystem.FileSystem | Scope.Scope> {
  const fs = yield* FileSystem.FileSystem;

  const info = yield* fs.stat(filePath).pipe(Effect.option);

  if (Option.isNone(info) || info.value.type !== "File") return Option.none();

  const size = BigInt(info.value.size);

  if (size < BigInt(MOVIEHASH_CHUNK_BYTES)) return Option.none();

  const opened = yield* fs.open(filePath, { flag: "r" }).pipe(Effect.option);

  if (Option.isNone(opened)) return Option.none();

  const head = yield* readExact(opened.value, 0n, MOVIEHASH_CHUNK_BYTES);

  const tail = yield* readExact(
    opened.value,
    size - BigInt(MOVIEHASH_CHUNK_BYTES),
    MOVIEHASH_CHUNK_BYTES,
  );

  if (Option.isNone(head) || Option.isNone(tail)) return Option.none();

  return Option.fromUndefinedOr(computeMovieHashFromBuffers(size, head.value, tail.value));
}, Effect.scoped);
