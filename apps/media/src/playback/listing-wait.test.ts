import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Clock, Duration, Effect, FileSystem, Layer, Option, Path, Result } from "effect";

import { MediaFileId } from "@lar-media/contracts/ids";

import * as MediaTools from "../media/media-tools.ts";
import { SDR_BT709 } from "../testing/colours.ts";
import { writeFakeFfmpeg } from "../testing/fake-ffmpeg.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as Inventory from "./capability-inventory.ts";
import * as TranscodeCapabilities from "./transcode-capabilities.ts";
import { planVideo, type VideoIntent } from "./video-pipeline.ts";
import { sdrTarget, type SourceVideo } from "./video-ops.ts";

const hasFfmpeg = await ffmpegAvailable();

/** The build's listings answer after the probe budget has run out, as on a slow machine. */
const slowListing = await writeFakeFfmpeg({
  rules: [{ token: "-hwaccels", runs: "any", delayMs: 2_500 }],
});

/** The build's listings never answer. */
const listingHangs = await writeFakeFfmpeg({
  rules: [{ token: "-hwaccels", runs: "any", hang: true }],
});

const SDR: SourceVideo = {
  codec: "h264",
  pixelFormat: "yuv420p",
  depth: 8,
  colour: SDR_BT709,
  scan: "progressive",
  width: 320,
  height: 240,
};

const INTENT: VideoIntent = {
  targets: [sdrTarget("h264")],
  frameRate: undefined,
  bounds: { width: 1920, height: 1080 },
  cpuEncodeBounds: { width: 1920, height: 1080 },
  maxBitrate: undefined,
  burn: undefined,
};

const REQUEST: TranscodeCapabilities.Request = {
  scope: Inventory.sourceScope(MediaFileId.make("film"), 1, 1, 0),
  path: "/nonexistent/film.mkv",
  stream: 0,
  source: SDR,
  intent: INTENT,
  excluded: new Set(),
};

/** The capability service over `ffmpeg` on the CPU alone, with a 1 s probe budget. */
const servicesOf = (ffmpeg: string, listingWait: Duration.Duration) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-listing-wait-" });

      return TranscodeCapabilities.layer.pipe(
        Layer.provide(Layer.succeed(TranscodeCapabilities.NegotiationBudget, Duration.seconds(1))),
        Layer.provide(Layer.succeed(TranscodeCapabilities.ListingWait, listingWait)),
        Layer.provideMerge(MediaTools.layer),
        Layer.provide(
          testConfigLayer({
            FFMPEG_PATH: ffmpeg,
            DATA_DIR: path.join(folder, "data"),
            HARDWARE_ACCELERATION: "none",
          }),
        ),
      );
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));

const live = { excludeTestServices: true, timeout: "30 seconds" } as const;

const planned = (snapshot: Parameters<typeof planVideo>[2]) =>
  Result.map(planVideo(SDR, INTENT, snapshot), ({ pipeline }) =>
    pipeline.steps.map((step): string => step.impl),
  );

describe.skipIf(!hasFfmpeg)("the build listing's wait", () => {
  layer(
    servicesOf(slowListing, Duration.seconds(20)),
    live,
  )((it) => {
    it.effect(
      "a first negotiation waits past the probe budget for listings that are slow, and plans the CPU chain",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const started = yield* Clock.currentTimeMillis;
          const snapshot = yield* capabilities.resolve(REQUEST);
          const waited = (yield* Clock.currentTimeMillis) - started;

          assert.deepStrictEqual(
            planned(snapshot),
            Result.succeed(["decode.cpu", "scale.cpu", "encode.cpu.h264"]),
          );
          assert.isAtLeast(waited, 2_500, "it waited for the listings, past the 1 s budget");
        }),
      30_000,
    );
  });

  layer(
    servicesOf(listingHangs, Duration.seconds(2)),
    live,
  )((it) => {
    it.effect(
      "a negotiation whose listings never answer stops waiting at the listing's bound and the budget",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const started = yield* Clock.currentTimeMillis;
          const snapshot = yield* capabilities.resolve(REQUEST);
          const waited = (yield* Clock.currentTimeMillis) - started;

          assert.isTrue(Result.isFailure(planned(snapshot)), "nothing is proven without them");
          assert.isTrue(Option.isNone((yield* capabilities.inventory).build));
          assert.isAtLeast(waited, 2_000);
          assert.isBelow(waited, 6_000, "the listing's 2 s and the 1 s budget, with room to spare");
        }),
      30_000,
    );
  });
});
