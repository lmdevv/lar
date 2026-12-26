import { NodeServices } from "@effect/platform-node";
import { describe, expect, layer } from "@effect/vitest";
import { EpochMillis } from "@lar-media/contracts/units";
import { Effect, FileSystem, Layer } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as PhotoFiles from "./photo-files.ts";
import { cornerPicture, heif, photoToolsAvailable, rawWith } from "./testing/photo-fixtures.ts";
import { canMountDisks, mountSmallDisk } from "./testing/small-disk.ts";

const available = (await canMountDisks()) && (await photoToolsAvailable());

// Set where these tests must run, so a machine that cannot run them does not pass for one that did.
if (!available && process.env["LAR_REQUIRE_SMALL_DISK"] === "1") {
  throw new Error("a photo tool is missing, or a disk cannot be mounted in a namespace");
}

const TIMEOUT = 60_000;

const DISK_KIB = 128;

const testLayer = PhotoFiles.layer.pipe(
  Layer.provide(MediaTools.layer),
  Layer.provide(
    testConfigLayer({
      FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
      FFPROBE_PATH: process.env["FFPROBE_PATH"] ?? "ffprobe",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

/** A folder on a small disk of its own, for the scope. */
const smallDisk = Effect.acquireRelease(
  Effect.promise(() => mountSmallDisk(DISK_KIB)),
  ({ release }) => Effect.promise(release),
).pipe(Effect.map(({ folder }) => folder));

describe.skipIf(!available)("a disk that fills up", () => {
  layer(testLayer, { excludeTestServices: true, timeout: TIMEOUT })((it) => {
    // exiftool and heif-dec exit 0 having written half a picture, or an empty file.
    it.effect.each(
      ["jpg", "heic", "dng"].flatMap((extension) =>
        [0, 16].map((kibibytes) => ({ extension, kibibytes })),
      ),
    )(
      "blames the server, not the $extension, when $kibibytes KiB are left",
      Effect.fnUntraced(function* ({ extension, kibibytes }) {
        const fs = yield* FileSystem.FileSystem;
        const { read, derive } = yield* PhotoFiles.Service;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-photo-disk-" });
        const [jpeg, path] = [`${root}/corners.jpg`, `${root}/photo.${extension}`];

        yield* Effect.promise(() => cornerPicture(jpeg, 4000, 3000));
        yield* Effect.promise(async () => {
          if (extension === "heic") await heif(jpeg, path);

          if (extension === "dng") await rawWith(path, [jpeg], 1);
        });

        const [photo] = yield* read([
          { path: extension === "jpg" ? jpeg : path, modifiedAt: EpochMillis.make(0) },
        ]);

        const metadata = yield* Effect.fromResult(photo ?? (yield* Effect.die("no answer")));
        const roomy = yield* derive(metadata, `${root}/derived`);
        const folder = yield* smallDisk;

        yield* fs.writeFile(`${folder}/other`, new Uint8Array((DISK_KIB - kibibytes) * 1024));

        expect(roomy.partial).toBe(false);
        expect(yield* derive(metadata, folder).pipe(Effect.flip)).toBeInstanceOf(
          PhotoFiles.PhotoWorkFailed,
        );
      }, Effect.scoped),
      TIMEOUT,
    );
  });
});
