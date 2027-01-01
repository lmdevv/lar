import { Effect, FileSystem, Option } from "effect";

/** OpenSubtitles hashes the first and last 64 KiB of the media file. */
export const MOVIEHASH_CHUNK_BYTES = 65_536;

const UINT64_MASK = 0xffff_ffff_ffff_ffffn;

const sumUint64Le = (bytes: Uint8Array): bigint => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const limit = bytes.byteLength - (bytes.byteLength % 8);
  let sum = 0n;

  for (let offset = 0; offset < limit; offset += 8) {
    sum = (sum + view.getBigUint64(offset, true)) & UINT64_MASK;
  }

  return sum;
};

/**
 * Computes the standard 64-bit OpenSubtitles `moviehash` (16 lowercase hex chars) from a file's
 * byte size and its leading and trailing 64 KiB chunks.
 */
export const computeMovieHashFromChunks = (
  fileSize: bigint,
  head: Uint8Array,
  tail: Uint8Array,
): string => {
  const hash = (fileSize + sumUint64Le(head) + sumUint64Le(tail)) & UINT64_MASK;

  return hash.toString(16).padStart(16, "0");
};

const readExact = Effect.fnUntraced(function* (
  file: FileSystem.File,
  position: bigint,
  length: number,
) {
  const output = new Uint8Array(length);
  let filled = 0;

  while (filled < length) {
    const chunk = yield* file.readAlloc(length - filled, { position: position + BigInt(filled) });

    if (Option.isNone(chunk) || chunk.value.byteLength === 0) return Option.none<Uint8Array>();

    output.set(chunk.value, filled);
    filled += chunk.value.byteLength;
  }

  return Option.some(output);
});

/**
 * Computes the 64-bit OpenSubtitles `moviehash` of the local media file at `path`.
 * Returns `None` if the file is smaller than 64 KiB or cannot be read.
 */
export const computeMovieHash = (
  path: string,
): Effect.Effect<Option.Option<string>, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.open(path);
    const info = yield* file.stat;
    const size = BigInt(info.size);

    if (size < BigInt(MOVIEHASH_CHUNK_BYTES)) return Option.none<string>();

    const head = yield* readExact(file, 0n, MOVIEHASH_CHUNK_BYTES);

    if (Option.isNone(head)) return Option.none<string>();

    const tail = yield* readExact(
      file,
      size - BigInt(MOVIEHASH_CHUNK_BYTES),
      MOVIEHASH_CHUNK_BYTES,
    );

    if (Option.isNone(tail)) return Option.none<string>();

    return Option.some(computeMovieHashFromChunks(size, head.value, tail.value));
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
