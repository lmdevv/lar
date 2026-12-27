import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";

import { Effect, Option } from "effect";

import * as Files from "./music-files.ts";

const HASH = /^[0-9a-f]{64}$/;

const UNKNOWN_TYPE = "application/octet-stream";

/** True when `hash` has the shape of an artwork hash, which also rules out path tricks. */
export const isArtHash = (hash: string): boolean => HASH.test(hash);

/**
 * The folder music's artwork lives in under the server's `DATA_DIR`. It is not a cache: the
 * catalog names each artwork by its hash, and only the art collector deletes one nothing uses.
 */
export const artDirectory = (dataDir: string): string => join(dataDir, "music", "art");

/** Absolute path of the artwork with `hash`. */
export const artPath = (dataDir: string, hash: string): string => join(artDirectory(dataDir), hash);

/**
 * Stores image bytes once, as written now, and returns their SHA-256 hex hash. Bytes that are not
 * a PNG, JPEG, GIF, or WebP image are not stored, so the art route never serves anything else.
 */
export const saveArt = Effect.fn("ArtStore.save")(function* (dataDir: string, bytes: Uint8Array) {
  if (imageContentType(bytes) === UNKNOWN_TYPE) return Option.none<string>();
  const hash = createHash("sha256").update(bytes).digest("hex");
  const path = artPath(dataDir, hash);

  // The collector deletes unused artwork by its age, and the catalog names these bytes only once
  // the caller has stored them, so artwork that is already here counts as written now.
  yield* Files.touch(path).pipe(
    Effect.catchIf(
      (error) => error.missing,
      () =>
        Files.makeDirectory(artDirectory(dataDir)).pipe(
          Effect.andThen(Files.writeFileAtomic(path, bytes, randomUUID())),
        ),
    ),
  );

  return Option.some(hash);
});

/** What `deleteArt` did with each hash it was given. */
interface DeletedArt {
  readonly removed: number;
  /** Hashes whose file was written at or after `before`, left for a later try. */
  readonly tooNew: ReadonlyArray<string>;
}

/**
 * Deletes the stored artwork of `hashes` that was last written before `before`, like `sweepArt`
 * but without listing the art store. Hashes with no stored file are skipped.
 */
export const deleteArt = Effect.fn("ArtStore.delete")(function* (
  dataDir: string,
  hashes: Iterable<string>,
  before: number,
) {
  const outcomes = yield* Effect.forEach(
    [...hashes].filter(isArtHash),
    (hash) =>
      Effect.gen(function* () {
        const path = artPath(dataDir, hash);
        const info = yield* Files.statPath(path).pipe(Effect.option);

        if (Option.isNone(info)) return "gone" as const;

        if (info.value.mtimeMs >= before) return hash;
        yield* Files.removePath(path);

        return "removed" as const;
      }),
    { concurrency: 8 },
  );

  const deleted: DeletedArt = {
    removed: outcomes.filter((outcome) => outcome === "removed").length,
    tooNew: outcomes.filter((outcome) => isArtHash(outcome)),
  };

  return deleted;
});

/**
 * Deletes stored artwork whose hash is not in `inUse`, and leftovers of interrupted writes, when
 * they were last written before `before` (milliseconds since the epoch). Artwork written since
 * may belong to a scan that has not stored its songs yet. Other files are left alone.
 *
 * @returns How many files were deleted.
 */
export const sweepArt = Effect.fn("ArtStore.sweep")(function* (
  dataDir: string,
  inUse: ReadonlySet<string>,
  before: number,
) {
  const files = yield* Files.listFiles(artDirectory(dataDir));

  const old = files.filter((file) => file.mtimeMs < before).map((file) => basename(file.path));
  const leftovers = old.filter((name) => name.endsWith(".part"));

  yield* Effect.forEach(leftovers, (name) => Files.removePath(join(artDirectory(dataDir), name)), {
    discard: true,
  });

  // Checks each age again, since artwork may have been saved again since the listing.
  const { removed } = yield* deleteArt(
    dataDir,
    old.filter((name) => !inUse.has(name)),
    before,
  );

  return leftovers.length + removed;
});

/** The image `Content-Type` from the first bytes of a file. */
export const imageContentType = (head: Uint8Array): string => {
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47)
    return "image/png";

  if (head[0] === 0xff && head[1] === 0xd8) return "image/jpeg";

  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return "image/gif";
  const text = new TextDecoder().decode(head.subarray(0, 12));

  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";

  return UNKNOWN_TYPE;
};
