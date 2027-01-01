import { Effect, FileSystem, Option } from "effect";

const PART = 64 * 1024;

const sumOf = (bytes: Uint8Array): bigint => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0n;

  for (let offset = 0; offset + 8 <= bytes.byteLength; offset += 8)
    sum += view.getBigUint64(offset, true);

  return sum;
};

/**
 * The hash OpenSubtitles knows a video file by: its size plus the 64-bit words of its first and
 * last 64 KiB, in 16 hex digits. None for a file that is too short or cannot be read.
 */
export const movieHash = Effect.fn("MovieHash.movieHash")(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.open(path, { flag: "r" });
    const { size } = yield* file.stat;

    if (size < PART) return Option.none<string>();

    const first = yield* file.readAlloc(PART);

    yield* file.seek(size - BigInt(PART), "start");

    const last = yield* file.readAlloc(PART);

    if (Option.isNone(first) || Option.isNone(last)) return Option.none<string>();

    if (first.value.byteLength !== PART || last.value.byteLength !== PART)
      return Option.none<string>();

    const sum = BigInt.asUintN(64, BigInt(size) + sumOf(first.value) + sumOf(last.value));

    return Option.some(sum.toString(16).padStart(16, "0"));
  },
  Effect.scoped,
  Effect.orElseSucceed(() => Option.none<string>()),
);
