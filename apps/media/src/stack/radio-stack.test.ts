import { once } from "node:events";
import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Duration, Effect, Exit, Layer, Predicate, Redacted, Scope } from "effect";
import { HttpServer } from "effect/http";
import { expect, it } from "vitest";

import * as CoreSession from "../core/core-session.ts";
import * as CoreTickets from "../core/core-tickets.ts";
import { serve } from "../http/http-server.ts";
import * as Routes from "../music/radio/routes.ts";
import { localUpstream } from "../music/radio/testing.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import { ticketKeysText } from "../testing/core-host.ts";
import { core, issueServiceKey, personIn, stackPasses } from "../testing/core-stack.ts";
import { testConfigLayer } from "../testing/test-config.ts";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

it.skipIf(core === undefined)(
  "withdraws a live station from an SDK listener on a household revoke",
  async () => {
    if (core === undefined) return;
    const scope = await run(Scope.make());

    const upstream = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "audio/mpeg" });
      response.write("live");
    });

    try {
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      const address = upstream.address();

      if (address === null || Predicate.isString(address)) throw new Error("Expected TCP");

      const owner = await personIn(scope, "member");
      const listener = await personIn(scope, "member");

      const station = await run(
        owner.platform.music.radio.create({
          name: "Studio",
          url: `http://station.test:${String(address.port)}/live`,
          shared: true,
        }),
      );

      const play = await run(listener.platform.music.radio.play(station));

      const server = serve(Routes.layer).pipe(
        Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
        Layer.provide(
          CoreTickets.layer({
            ticketKeys: Redacted.make(ticketKeysText()),
            idle: Duration.minutes(1),
          }),
        ),
        Layer.provide([
          CoreSession.layer({ convexUrl: core.url, apiKey: await issueServiceKey() }),
          StreamOwners.layer,
          localUpstream,
          testConfigLayer({}),
        ]),
        Layer.provide([stackPasses, NodeServices.layer]),
      );

      const context = await run(Layer.buildWithScope(server, scope));

      const base = await run(
        HttpServer.addressFormattedWith(Effect.succeed).pipe(Effect.provideContext(context)),
      );

      const url = `${base}${play.streamPath}?ticket=${encodeURIComponent(play.ticket)}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });

      expect(response.status).toBe(200);

      const reader: ReadableStreamDefaultReader<Uint8Array> | undefined =
        response.body?.getReader();

      if (reader === undefined) throw new Error("Missing live stream");
      const chunk = await reader.read();

      if (chunk.done) throw new Error("Station ended before audio");
      expect(new TextDecoder().decode(chunk.value)).toBe("live");
      await run(owner.platform.music.radio.share({ ...station, access: "private" }));
      expect((await reader.read()).done).toBe(true);
      expect((await fetch(url, { signal: AbortSignal.timeout(5000) })).status).toBe(410);
      await run(owner.platform.music.radio.remove(station));
    } finally {
      upstream.closeAllConnections();
      upstream.close();
      await run(Scope.close(scope, Exit.void));
    }
  },
  30_000,
);
