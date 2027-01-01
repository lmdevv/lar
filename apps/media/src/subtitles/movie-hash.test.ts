import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";

import { movieHash } from "./movie-hash.ts";

describe("movieHash", () => {
  layer(NodeServices.layer)((it) => {
    const hashOf = Effect.fnUntraced(function* (bytes: Uint8Array) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fs.makeTempDirectoryScoped(), "film.mkv");

      yield* fs.writeFile(file, bytes);

      return Option.getOrUndefined(yield* movieHash(file));
    });

    it.effect("adds the size and the words of the first and last 64 KiB, past 64 bits", () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* hashOf(new Uint8Array(200_000)), "0000000000030d40");

        const marked = new Uint8Array(200_000);

        marked[0] = 1; // The first word: 1.
        marked[100_000] = 255; // Between the two parts: not counted.
        marked[200_000 - 7] = 2; // The last word's second byte: 0x200.
        assert.strictEqual(yield* hashOf(marked), "0000000000030f41");

        // 16,384 words of 2^64 - 1 are -16,384.
        assert.strictEqual(yield* hashOf(new Uint8Array(131_072).fill(255)), "000000000001c000");
      }),
    );

    it.effect("has none for a file that is too short or gone", () =>
      Effect.gen(function* () {
        assert.isUndefined(yield* hashOf(new Uint8Array(65_535)));
        assert.isTrue(Option.isNone(yield* movieHash("/nonexistent/film.mkv")));
      }),
    );
  });
});
