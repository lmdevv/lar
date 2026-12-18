import { NodeHttpClient } from "@effect/platform-node";

import { layerWith } from "./upstream.ts";

/** Routes a checked station.test socket to a loopback HTTP fixture. */
export const localUpstream = layerWith(
  async (host) => (host === "station.test" ? [{ address: "8.8.8.8", family: 4 }] : []),
  (guard) =>
    NodeHttpClient.makeAgent({
      keepAlive: false,
      lookup: (host, options, done) =>
        guard(host, options, (error) => {
          if (error !== null || host !== "station.test")
            return done(error ?? new Error("Unknown station"), "");

          if (options.all === true) return done(null, [{ address: "127.0.0.1", family: 4 }]);

          done(null, "127.0.0.1", 4);
        }),
    }),
);
