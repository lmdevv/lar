import { Cache, Effect, Exit, FileSystem, Semaphore } from "effect";

import * as MediaTools from "../../media/media-tools.ts";
import { runPiped } from "../music-tools.ts";
import { readBounded } from "../radio/playlists.ts";
import * as RadioSource from "../radio/source.ts";

const MAX_INPUT = 1024 * 1024;

const PREFIX = "data:image/jpeg;base64,";

const MAX_JPEG = Math.floor((32 * 1024 - PREFIX.length) / 4) * 3;

const thumbnail = (file: string) => [
  "-nostdin",
  "-v",
  "error",
  "-xerror",
  "-max_alloc",
  "67108864",
  "-threads",
  "1",
  "-max_pixels",
  "16777216",
  "-max_streams",
  "32",
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "png_pipe,jpeg_pipe,webp_pipe,ico,gif",
  "-codec_whitelist",
  "png,mjpeg,webp,bmp,gif",
  "-i",
  file,
  "-filter_complex_threads",
  "1",
  "-filter_complex",
  [
    "color=0x767676:s=192x192[bg]",
    "[0:v]scale=192:192:force_original_aspect_ratio=decrease,setsar=1[fg]",
    "[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,sidedata=mode=delete",
  ].join(";"),
  "-map_metadata",
  "-1",
  "-frames:v",
  "1",
  "-c:v",
  "mjpeg",
  "-threads",
  "1",
  "-q:v",
  "3",
  "-f",
  "image2pipe",
  "pipe:3",
];

/** Shares each broadcaster's logo across listeners. Returns null when the logo is unavailable. */
export const make = Effect.gen(function* () {
  const upstream = yield* RadioSource.Service;
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* MediaTools.Service;
  const slots = yield* Semaphore.make(4);

  const load = Effect.fnUntraced(
    function* (url: string) {
      const source = yield* upstream.open(url, "artwork");
      const bytes = yield* readBounded(source, MAX_INPUT);
      const file = yield* fs.makeTempFileScoped();
      yield* fs.writeFile(file, bytes);
      const image = Buffer.alloc(MAX_JPEG);
      let size = 0;

      yield* runPiped(tools, thumbnail(file), (chunk) => {
        if (size + chunk.length > MAX_JPEG)
          return Effect.fail(new RadioSource.RadioError({ reason: "unsupported" }));

        image.set(chunk, size);
        size += chunk.length;

        return Effect.void;
      });

      return size === 0 ? null : PREFIX + image.toString("base64", 0, size);
    },
    Effect.scoped,
    Effect.timeout("8 seconds"),
    slots.withPermits(1),
    Effect.orElseSucceed(() => null),
  );

  const images = yield* Cache.makeWith(load, {
    capacity: 512,
    timeToLive: (exit) => (Exit.isFailure(exit) ? 0 : exit.value === null ? "5 minutes" : "1 day"),
  });

  return (url: string) => Cache.get(images, url);
});
