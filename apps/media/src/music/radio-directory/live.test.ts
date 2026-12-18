import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Context, Effect, FileSystem, Layer } from "effect";

import * as DiskCache from "../../disk-cache.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import * as Directory from "./provider.ts";

describe.skipIf(process.env["RADIO_BROWSER_SMOKE"] !== "1")("live Radio Browser", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect(
      "downloads the directory and resolves a search result without reporting a play",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dataDir = yield* fs.makeTempDirectoryScoped();

          const live = Directory.layer.pipe(
            Layer.provide(DiskCache.layer),
            Layer.provide(testConfigLayer({ DATA_DIR: dataDir })),
          );

          const directory = Context.get(yield* Layer.build(live), Directory.Service);
          const [station] = yield* directory.search({ limit: 1 });

          assert.isDefined(station);
          assert.deepStrictEqual(yield* directory.resolve(station.stationuuid), station);
          assert.isNotEmpty(yield* directory.facets({ facet: "country" }));
        }),
      150_000,
    );
  });
});
