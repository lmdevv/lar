import { join } from "node:path";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import { brightBox, burnedFrame, burnPlan, FILLED, film, near } from "../testing/burn-in-runs.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";

const hasFfmpeg = await ffmpegAvailable();

const FIXTURES = join(import.meta.dirname, "..", "testing", "fixtures");

const VOBSUB = join(FIXTURES, "vobsub.mkv");

/** A gray 5 s lavfi picture of `size` (`WxH`). */
const picture = (size: string) => `color=c=gray:s=${size}:r=25:d=5`;

describe.skipIf(!hasFfmpeg)("an image subtitle's canvas on the CPU chain", () => {
  layer(
    MediaTools.layer.pipe(
      Layer.provide(testConfigLayer({})),
      Layer.provideMerge(NodeServices.layer),
    ),
    { excludeTestServices: true, timeout: "300 seconds" },
  )((it) => {
    it.effect(
      "draws DVB and XSUB tracks on the canvas their display definition or file gives",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-dvb-" });
          const size = { width: 640, height: 360 };

          // The DVD track a 720x576 DVB or XSUB one is made from draws where those must.
          const dvd = yield* film(
            root,
            "dvd.mkv",
            picture("640x360"),
            ["-i", VOBSUB],
            ["-c:s", "copy"],
          );

          const dvdBox = brightBox(
            yield* burnedFrame(dvd, burnPlan(size, "dvd_subtitle", 1, "cpu"), join(root, "dvd"), 1),
            640,
          );

          assert.isDefined(dvdBox, "the DVD track draws");

          // DVB in MPEG-TS, as broadcasts carry it: the encoder gives an HD canvas a display
          // definition. The picture starts 1.4 s into the stream's clock. XSUB holds four colours,
          // as DVD subtitles do, and AVI stores its 720x576 canvas.
          const tracks = [
            {
              name: "DVB 720x576",
              file: "dvb-720x576.ts",
              encoder: "dvbsub",
              codec: "dvb_subtitle",
              input: ["-canvas_size", "720x576", "-i", VOBSUB],
              at: 2.4,
              expected: dvdBox,
            },
            {
              name: "DVB 1280x720",
              file: "dvb-1280x720.ts",
              encoder: "dvbsub",
              codec: "dvb_subtitle",
              input: ["-itsoffset", "1", "-i", join(FIXTURES, "pgs-720.sup")],
              at: 3.5,
              expected: [164, 304, 475, 335],
            },
            {
              name: "XSUB",
              file: "xsub.avi",
              encoder: "xsub",
              codec: "xsub",
              input: ["-canvas_size", "720x576", "-i", VOBSUB],
              at: 1,
              expected: dvdBox,
            },
          ] as const;

          for (const track of tracks) {
            const muxed = yield* film(root, track.file, picture("640x360"), track.input, [
              "-c:s",
              track.encoder,
            ]);

            const gray = yield* burnedFrame(
              muxed,
              burnPlan(size, track.codec, 1, "cpu"),
              join(root, track.file.replace(".", "-")),
              track.at,
            );

            near(brightBox(gray, size.width), track.expected, track.name);
          }
        }).pipe(Effect.scoped),
      240_000,
    );

    it.effect(
      "draws a PGS canvas ffmpeg learns only from its first packet at the picture's height, centred",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-pgs-late-" });

          // x264's CBR filler holds each flat gray picture at 40 Mbit/s, so ffmpeg's probe reads
          // about a second and the bar, from 2.5 s, is past it. Nothing in the picture comes near
          // the 200 `brightBox` counts from but the bar's white.
          const cases = [
            {
              name: "1280x720 canvas over 1920x1080",
              sup: "pgs-720.sup",
              size: { width: 1920, height: 1080 },
              expected: [492, 912, 1427, 1007],
            },
            {
              name: "1920x1080 canvas over 1920x800",
              sup: "pgs-1080.sup",
              size: { width: 1920, height: 800 },
              expected: [613, 676, 1304, 745],
            },
          ] as const;

          for (const item of cases) {
            const late = yield* film(
              root,
              `${item.sup}-${String(item.size.height)}.mkv`,
              `color=c=gray:s=${String(item.size.width)}x${String(item.size.height)}:r=24:d=4`,
              ["-itsoffset", "2.5", "-i", join(FIXTURES, item.sup)],
              [...FILLED, "-c:s", "copy"],
            );

            const gray = yield* burnedFrame(
              late,
              burnPlan(item.size, "hdmv_pgs_subtitle", 1, "cpu"),
              join(root, item.name.replaceAll(" ", "-")),
              3.5,
            );

            near(brightBox(gray, item.size.width), item.expected, item.name);
          }
        }).pipe(Effect.scoped),
      240_000,
    );
  });
});
