import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";

import {
  MOVIEHASH_CHUNK_BYTES,
  MOVIEHASH_MIN_BYTES,
  computeMovieHash,
  computeMovieHashFromChunks,
} from "./moviehash.ts";

const makeChunk = (fill: (index: number) => number): Uint8Array => {
  const bytes = new Uint8Array(MOVIEHASH_CHUNK_BYTES);

  for (let i = 0; i < bytes.length; i += 1) bytes[i] = fill(i) & 0xff;

  return bytes;
};

describe("OpenSubtitles moviehash", () => {
  layer(NodeServices.layer)((it) => {
    it.effect("matches the standard 64-bit little-endian sum modulo 2^64 with file size", () =>
      Effect.sync(() => {
        const head = new Uint8Array(MOVIEHASH_CHUNK_BYTES);
        const tail = new Uint8Array(MOVIEHASH_CHUNK_BYTES);
        const headView = new DataView(head.buffer);
        const tailView = new DataView(tail.buffer);

        // Place values that trigger a 64-bit overflow wraparound:
        // size + 0xffff_ffff_ffff_fff0 + 0x0000_0000_0000_0020 + 0x0102_0304_0506_0708
        const fileSize = BigInt(MOVIEHASH_MIN_BYTES + 12_345);

        headView.setBigUint64(0, 0xffff_ffff_ffff_fff0n, true);
        headView.setBigUint64(8, 0x0000_0000_0000_0020n, true);
        tailView.setBigUint64(0, 0x0102_0304_0506_0708n, true);

        const expected = (
          (fileSize + 0xffff_ffff_ffff_fff0n + 0x0000_0000_0000_0020n + 0x0102_0304_0506_0708n) &
          0xffff_ffff_ffff_ffffn
        )
          .toString(16)
          .padStart(16, "0");

        const actual = computeMovieHashFromChunks(fileSize, head, tail);

        assert.isTrue(Option.isSome(actual));
        assert.strictEqual(Option.getOrUndefined(actual), expected);
        assert.strictEqual(Option.getOrUndefined(actual)?.length, 16);
      }),
    );

    it.effect("rejects files smaller than 128 KiB and constant or all-zero padding", () =>
      Effect.sync(() => {
        const variedHead = makeChunk((i) => (i * 31 + 7) & 0xff);
        const variedTail = makeChunk((i) => (i * 17 + 3) & 0xff);
        const allZero = new Uint8Array(MOVIEHASH_CHUNK_BYTES);
        const constantPad = new Uint8Array(MOVIEHASH_CHUNK_BYTES).fill(0xaa);

        assert.isTrue(
          Option.isNone(
            computeMovieHashFromChunks(BigInt(MOVIEHASH_MIN_BYTES - 1), variedHead, variedTail),
          ),
        );
        assert.isTrue(
          Option.isNone(computeMovieHashFromChunks(BigInt(MOVIEHASH_MIN_BYTES), allZero, allZero)),
        );
        assert.isTrue(
          Option.isNone(
            computeMovieHashFromChunks(BigInt(MOVIEHASH_MIN_BYTES), constantPad, variedTail),
          ),
        );
        assert.isTrue(
          Option.isNone(
            computeMovieHashFromChunks(BigInt(MOVIEHASH_MIN_BYTES), variedHead, allZero),
          ),
        );
      }),
    );

    it.effect("hashes head and tail 64 KiB on disk and ignores middle bytes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "media-moviehash-" });

        const small = path.join(dir, "small.bin");
        const movie = path.join(dir, "movie.mkv");

        yield* fs.writeFile(
          small,
          makeChunk((i) => i),
        );
        assert.isTrue(Option.isNone(yield* computeMovieHash(small)));
        assert.isTrue(Option.isNone(yield* computeMovieHash(path.join(dir, "missing.mkv"))));

        const totalBytes = MOVIEHASH_MIN_BYTES + 4096;
        const content = new Uint8Array(totalBytes);

        for (let i = 0; i < totalBytes; i += 1) content[i] = (i * 73 + 19) & 0xff;

        yield* fs.writeFile(movie, content);
        const firstHash = yield* computeMovieHash(movie);

        assert.isTrue(Option.isSome(firstHash));

        // Flip bytes strictly inside the middle window: moviehash must remain identical.
        const middleChanged = new Uint8Array(content);

        middleChanged[MOVIEHASH_CHUNK_BYTES + 100] =
          (middleChanged[MOVIEHASH_CHUNK_BYTES + 100] ?? 0) ^ 0xff;
        yield* fs.writeFile(movie, middleChanged);
        const afterMiddle = yield* computeMovieHash(movie);

        assert.strictEqual(Option.getOrUndefined(afterMiddle), Option.getOrUndefined(firstHash));

        // Flip one byte in the tail 64 KiB window: moviehash must change.
        const tailChanged = new Uint8Array(middleChanged);

        tailChanged[totalBytes - 1] = (tailChanged[totalBytes - 1] ?? 0) ^ 0x01;
        yield* fs.writeFile(movie, tailChanged);
        const afterTail = yield* computeMovieHash(movie);

        assert.isTrue(Option.isSome(afterTail));
        assert.notStrictEqual(Option.getOrUndefined(afterTail), Option.getOrUndefined(firstHash));
      }),
    );
  });
});
