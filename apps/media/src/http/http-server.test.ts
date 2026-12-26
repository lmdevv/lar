import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { NodeHttpServer } from "@effect/platform-node";
import { Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Scope } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { describe, expect, it } from "vitest";

import { createNodeServer, serve, tracesRequest } from "./http-server.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

describe("server spans", () => {
  it("traces paths on this server outside ticketed and OAuth routes", () => {
    for (const url of [
      "/api/health",
      "/invite/code",
      "/photos/timeline",
      "/%5Cinvite/code",
      "/sign-in?redirect=x",
    ]) {
      expect(tracesRequest(url), url).toBe(true);
    }
  });

  it("traces no ticketed or OAuth URL and no URL a span would read with another host", () => {
    for (const url of [
      "/media/hls/abc/1/index.m3u8?token=x",
      "/./media/hls/abc/1/index.m3u8?token=x",
      "/media/music/stream/abc?ticket=x&p=fmp4-aac",
      "/music/art/0123?ticket=x",
      "/artwork/0123?ticket=x",
      "/photos/image/abc/0/thumb/k1.s?ticket=x",
      "/api/photos/uploads/abc",
      "/./artwork/0123?ticket=x",
      // Other spellings the router reads as the same path.
      "/Photos/Image/abc/0/thumb/k1.s?ticket=x",
      "/photos/%69mage/abc/0/thumb/k1.s?ticket=x",
      "/photos//image/abc/0/thumb/k1.s?ticket=x",
      "/photos/image/../0/thumb/k1.s?ticket=x",
      "/%4dedia/hls/abc/1/index.m3u8?token=x",
      "/MUSIC/art/0123?ticket=x",
      "/Artwork/0123?ticket=x",
      "/api/OAuth/authorize?client_id=mc_1&state=s",
      "/api/oauth/authorize?client_id=mc_1&state=s",
      "//invite/code",
      "/\\invite/code",
      "\\\\invite/code",
      "\\/invite/code",
      "http://elsewhere/invite/code",
    ]) {
      expect(tracesRequest(url), url).toBe(false);
    }
  });
});

describe("a HEAD whose client leaves", () => {
  it("never holds up the server's shutdown", async () => {
    const started = await run(Deferred.make<void>());
    const left = await run(Deferred.make<void>());

    // A HEAD the router answers from this GET route, which never answers.
    const route = HttpRouter.add(
      "GET",
      "/never",
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(left, undefined)),
      ),
    );

    const scope = await run(Scope.make());

    const built = await run(
      Layer.buildWithScope(
        serve(route).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(createServer, {
              port: 0,
              host: "127.0.0.1",
              gracefulShutdownTimeout: Duration.millis(100),
            }),
          ),
        ),
        scope,
      ),
    );

    const baseUrl = await run(
      HttpServer.addressFormattedWith((url) => Effect.succeed(url)).pipe(
        Effect.provideContext(built),
      ),
    );

    const client = new AbortController();

    const asked = fetch(`${baseUrl}/never`, { method: "HEAD", signal: client.signal }).catch(
      () => null,
    );

    await run(Deferred.await(started));
    client.abort();
    await asked;
    await run(Deferred.await(left));

    const closed = await run(
      Scope.close(scope, Exit.void).pipe(
        Effect.forkDetach,
        Effect.flatMap((closing) =>
          Fiber.await(closing).pipe(Effect.timeoutOption(Duration.seconds(5))),
        ),
      ),
    );

    expect(Option.isSome(closed)).toBe(true);
  }, 30_000);
});

/**
 * Sends `request` on `socket` and resolves with the status line of the response; rejects when the
 * server has closed the connection, or closes it before answering.
 */
const ask = (socket: Socket, request: string): Promise<string> =>
  new Promise((resolve, reject) => {
    if (socket.destroyed) {
      reject(new Error("the server closed the connection"));

      return;
    }

    let received = "";

    const onData = (chunk: Buffer) => {
      received += chunk.toString("latin1");

      const headEnd = received.indexOf("\r\n\r\n");
      const length = /\r\ncontent-length: *(\d+)/i.exec(received)?.[1];

      if (headEnd === -1 || length === undefined) return;

      if (received.length < headEnd + 4 + Number(length)) return;

      socket.off("data", onData).off("close", onClose);
      resolve(received.slice(0, received.indexOf("\r\n")));
    };

    const onClose = () => {
      socket.off("data", onData);
      reject(new Error("the server closed the connection"));
    };

    socket.on("data", onData).once("close", onClose);
    socket.write(request);
  });

describe("an idle connection", () => {
  // This waits in real time, past the 6 s at which Node's defaults close an idle connection (a 5 s
  // keep-alive and its 1 s buffer): the server closes it on its own timer, which no test clock moves.
  it("still takes a POST after Node's default idle limit", async () => {
    const route = HttpRouter.add("POST", "/sign-in", Effect.succeed(HttpServerResponse.text("ok")));
    const scope = await run(Scope.make());

    const built = await run(
      Layer.buildWithScope(
        serve(route).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(createNodeServer, { port: 0, host: "127.0.0.1" }),
          ),
        ),
        scope,
      ),
    );

    const baseUrl = await run(
      HttpServer.addressFormattedWith((url) => Effect.succeed(url)).pipe(
        Effect.provideContext(built),
      ),
    );

    const socket = connect(Number(new URL(baseUrl).port), "127.0.0.1");
    const post = `POST /sign-in HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`;

    try {
      expect(await ask(socket, post)).toBe("HTTP/1.1 200 OK");

      await sleep(6_500);

      expect(await ask(socket, post)).toBe("HTTP/1.1 200 OK");
    } finally {
      socket.destroy();
      await run(Scope.close(scope, Exit.void));
    }
  }, 20_000);
});
