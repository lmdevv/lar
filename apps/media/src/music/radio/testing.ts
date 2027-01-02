import { createServer, type RequestListener } from "node:http";

import { NodeHttpClient } from "@effect/platform-node";
import { Effect, Predicate } from "effect";

import { layerWith } from "./upstream.ts";

/** Routes a checked station.test socket to a loopback HTTP fixture. */
export const localUpstream = layerWith(
  async (host) => (host === "station.test" ? [{ address: "8.8.8.8", family: 4 }] : []),
  (guard) =>
    NodeHttpClient.makeAgent({
      keepAlive: false,
      lookup: (host, options, done) =>
        guard(host, options, (error) => {
          if (error !== null || host !== "station.test") {
            done(error ?? new Error("Unknown station"), "");

            return;
          }

          if (options.all === true) {
            done(null, [{ address: "127.0.0.1", family: 4 }]);

            return;
          }

          done(null, "127.0.0.1", 4);
        }),
    }),
);

/** Serves a station.test fixture for the lifetime of the test scope. */
export const serveStation = Effect.fnUntraced(function* (handle: RequestListener) {
  const server = createServer(handle);
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const address = server.address();

  if (address === null || Predicate.isString(address))
    return yield* Effect.die("Radio fixture failed to bind");

  return "http://station.test:" + String(address.port);
});
