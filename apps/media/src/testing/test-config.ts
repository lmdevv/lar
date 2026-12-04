import { ConfigProvider, Layer } from "effect";

import * as MediaConfig from "../media-config.ts";

/**
 * `MediaConfig` decoded from an environment record, with defaults for the required names,
 * `TMDB=off`, and `LAR_UPDATE_CHECK=false`, so no test reaches TMDB or GitHub.
 * `overrides` replace defaults; pass `DATA_DIR`, `TRANSCODE_DIR`, and `LIBRARY_ROOTS` for tests
 * that touch the disk.
 */
export const testConfigLayer = (
  overrides: Readonly<Record<string, string>>,
): Layer.Layer<MediaConfig.Service> =>
  MediaConfig.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            LAR_BASE_URL: "http://127.0.0.1:4300",
            LIBRARY_ROOTS: "/nonexistent",
            DATA_DIR: "/nonexistent/data",
            TRANSCODE_DIR: "/nonexistent/transcode",
            HARDWARE_ACCELERATION: "none",
            TMDB: "off",
            LAR_UPDATE_CHECK: "false",
            ...overrides,
          },
        }),
      ),
    ),
    Layer.orDie,
  );
