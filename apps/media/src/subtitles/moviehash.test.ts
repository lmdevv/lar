import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";

import {
  MOVIEHASH_CHUNK_BYTES,
  computeMovieHash,
  computeMovieHashFromChunks,
} from "./moviehash.ts";

describe("OpenSubtitles moviehash", () => {
  it("computes 64-bit little-endian checksum with uint64 overflow wrapping", () => {
    const head = new Uint8Array(16);
    const tail = new Uint8Array(16);
    const headView = new DataView(head.buffer);
    const tailView = new DataView(tail.buffer);

    headView.setBigUint64(0, 0xffff_ffff_ffff_fff0n, true);
    headView.setBigUint64(8, 0x20n, true);
    tailView.setBigUint64(0, 0x10n, true);
    tailView.setBigUint64(8, 0x05n, true);

    // (16n + 0xfffffffffffffff0n + 0x20n + 0x10n + 0x05n) mod 2^64 = 0x35n
    assert.strictEqual(computeMovieHashFromChunks(16n, head, tail), "0000000000000035");
  });

  layer(NodeServices.layer)((test) => {
    test.effect("hashes first and last 64 KiB plus file size and ignores middle bytes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "moviehash-test-" });
        const mediaPath = path.join(dir, "sample.mkv");

        const bytes = new Uint8Array(MOVIEHASH_CHUNK_BYTES * 3);

        for (let i = 0; i < bytes.byteLength; i += 1) {
          bytes[i] = (i * 31 + 7) & 0xff;
        }

        yield* fs.writeFile(mediaPath, bytes);

        const initial = yield* computeMovieHash(mediaPath);

        assert.isTrue(Option.isSome(initial));

        if (Option.isNone(initial)) return;
        assert.match(initial.value, /^[0-9a-f]{16}$/u);

        // Mutating the middle chunk leaves the moviehash identical.
        const midMutated = new Uint8Array(bytes);
        midMutated[MOVIEHASH_CHUNK_BYTES + 123] =
          (midMutated[MOVIEHASH_CHUNK_BYTES + 123] ?? 0) ^ 0xff;
        yield* fs.writeFile(mediaPath, midMutated);

        const afterMid = yield* computeMovieHash(mediaPath);

        assert.deepStrictEqual(afterMid, initial);

        // Mutating the leading or trailing 64 KiB changes the hash.
        const headMutated = new Uint8Array(bytes);
        headMutated[42] = (headMutated[42] ?? 0) ^ 0x01;
        yield* fs.writeFile(mediaPath, headMutated);
        const afterHead = yield* computeMovieHash(mediaPath);

        assert.isTrue(Option.isSome(afterHead));
        assert.notDeepEqual(afterHead, initial);

        const tailMutated = new Uint8Array(bytes);
        tailMutated[tailMutated.byteLength - 9] =
          (tailMutated[tailMutated.byteLength - 9] ?? 0) ^ 0x01;
        yield* fs.writeFile(mediaPath, tailMutated);
        const afterTail = yield* computeMovieHash(mediaPath);

        assert.isTrue(Option.isSome(afterTail));
        assert.notDeepEqual(afterTail, initial);
      }),
    );

    test.effect("returns none for files smaller than 64 KiB or missing files", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "moviehash-small-" });
        const tiny = path.join(dir, "tiny.mkv");

        yield* fs.writeFile(tiny, new Uint8Array(1024));

        assert.deepStrictEqual(yield* computeMovieHash(tiny), Option.none());
        assert.deepStrictEqual(
          yield* computeMovieHash(path.join(dir, "missing.mkv")),
          Option.none(),
        );
      }),
    );
  });
});
