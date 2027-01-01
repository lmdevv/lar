import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, FileSystem, Option, Path } from "effect";

import {
  MOVIEHASH_CHUNK_BYTES,
  computeMovieHash,
  computeMovieHashFromBuffers,
} from "./moviehash.ts";
import { decodeSearchResponse, rankSubtitleMatches } from "./opensubtitles.ts";

describe("OpenSubtitles moviehash", () => {
  it("computes the exact 64-bit unsigned little-endian sum with wrap-around", () => {
    const head = new Uint8Array(MOVIEHASH_CHUNK_BYTES);
    const tail = new Uint8Array(MOVIEHASH_CHUNK_BYTES);
    const headView = new DataView(head.buffer);
    const tailView = new DataView(tail.buffer);

    // Put 0xffffffffffffffffn in head[0..8] and 0x0000000000000005n in tail[0..8].
    // With fileSize = 0x20000 (131072): (0x20000 + (2^64 - 1) + 5) mod 2^64 = 0x20004.
    headView.setBigUint64(0, 0xffffffffffffffffn, true);
    tailView.setBigUint64(0, 5n, true);

    assert.strictEqual(
      computeMovieHashFromBuffers(BigInt(MOVIEHASH_CHUNK_BYTES * 2), head, tail),
      "0000000000020004",
    );

    assert.isUndefined(computeMovieHashFromBuffers(BigInt(MOVIEHASH_CHUNK_BYTES - 1), head, tail));
  });

  it("ranks exact moviehash matches ahead of title-only matches", () => {
    const ranked = rankSubtitleMatches([
      {
        attributes: {
          language: "en",
          moviehash_match: false,
          files: [{ file_id: 101, file_name: "Film.2020.WEB-DL.srt" }],
        },
      },
      {
        attributes: {
          language: "en",
          hearing_impaired: true,
          moviehash_match: true,
          files: [{ file_id: 202, file_name: "Film.2020.BluRay.Exact.srt" }],
        },
      },
      {
        attributes: {
          language: "en",
          files: [{ file_id: 303, file_name: "Film.2020.DVDRip.srt" }],
        },
      },
    ]);

    assert.deepStrictEqual(
      ranked.map((match) => match.providerId),
      [202, 101, 303],
    );
    assert.isTrue(ranked[0]?.hearingImpaired);
    assert.strictEqual(ranked[0].moviehashMatch, true);
    assert.strictEqual(ranked[1]?.moviehashMatch, false);
    assert.isUndefined(ranked[2]?.moviehashMatch);
  });

  it.effect(
    "decodes OpenSubtitles responses where moviehash_match or hearing_impaired is null",
    () =>
      Effect.gen(function* () {
        const payload = JSON.stringify({
          data: [
            {
              attributes: {
                language: "en",
                hearing_impaired: null,
                moviehash_match: null,
                files: [{ file_id: 404, file_name: "Film.2020.NullMatch.srt" }],
              },
            },
            {
              attributes: {
                language: "en",
                hearing_impaired: false,
                moviehash_match: true,
                files: [{ file_id: 505, file_name: "Film.2020.ExactHash.srt" }],
              },
            },
          ],
        });

        const matches = yield* decodeSearchResponse(payload);

        assert.deepStrictEqual(matches, [
          {
            providerId: 505,
            language: "en",
            title: "Film.2020.ExactHash.srt",
            hearingImpaired: false,
            moviehashMatch: true,
          },
          {
            providerId: 404,
            language: "en",
            title: "Film.2020.NullMatch.srt",
            hearingImpaired: false,
          },
        ]);
      }),
  );

  layer(NodeServices.layer)((scoped) => {
    scoped.effect("hashes head and tail 64 KiB only and ignores middle bytes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "moviehash-" });

        const small = path.join(dir, "small.bin");

        yield* fs.writeFile(small, new Uint8Array(1024));
        assert.isTrue(Option.isNone(yield* computeMovieHash(small)));
        assert.isTrue(Option.isNone(yield* computeMovieHash(path.join(dir, "missing.bin"))));

        const size = MOVIEHASH_CHUNK_BYTES * 3;
        const firstBytes = new Uint8Array(size);
        const secondBytes = new Uint8Array(size);

        firstBytes[0] = 0x11;
        firstBytes[size - 1] = 0x22;
        secondBytes[0] = 0x11;
        secondBytes[size - 1] = 0x22;
        // Mutate the middle 64 KiB only; moviehash must stay identical.
        secondBytes[MOVIEHASH_CHUNK_BYTES + 123] = 0xff;

        const firstFile = path.join(dir, "first.mkv");
        const secondFile = path.join(dir, "second.mkv");

        yield* fs.writeFile(firstFile, firstBytes);
        yield* fs.writeFile(secondFile, secondBytes);

        const hash1 = yield* computeMovieHash(firstFile);
        const hash2 = yield* computeMovieHash(secondFile);

        assert.isTrue(Option.isSome(hash1));
        assert.isTrue(Option.isSome(hash2));
        assert.strictEqual(Option.getOrUndefined(hash1), Option.getOrUndefined(hash2));
        assert.match(
          Option.getOrElse(hash1, () => ""),
          /^[0-9a-f]{16}$/u,
        );
      }).pipe(Effect.scoped),
    );
  });
});
