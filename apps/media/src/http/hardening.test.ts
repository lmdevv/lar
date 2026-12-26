import { createServer } from "node:http";
import { request as nodeRequest } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { mediaCommands } from "@lar-media/contracts/media-commands";
import { UPLOAD_CHUNK_BYTES } from "@lar-media/contracts/photo-uploads";
import { Context, Effect, Layer, Option, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as MediaConfig from "../media-config.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as Hardening from "./hardening.ts";

class Site extends Context.Service<Site, { readonly baseUrl: string }>()("test/HardeningSite") {}

const UPLOAD_PATH = mediaCommands["artistArtwork.upload"].route.path;

const echo = (path: `/${string}`, method: "POST" | "PATCH" = "POST") =>
  HttpRouter.add(
    method,
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.text;

      return HttpServerResponse.text(String(body.length));
    }).pipe(Effect.orDie),
  );

const siteLayer = Layer.unwrap(
  Effect.sync(() => {
    const server = HttpRouter.serve(
      Layer.mergeAll(
        echo("/echo"),
        echo("/echo", "PATCH"),
        echo("/api/oauth/register"),
        echo("/mcp"),
        echo(UPLOAD_PATH),
        echo("/api/photos/uploads/:uploadId"),
        echo("/api/photos/uploads/:uploadId", "PATCH"),
        Hardening.layer,
      ),
      {
        disableLogger: true,
        disableListenLog: true,
      },
    ).pipe(
      Layer.provide(
        testConfigLayer({
          LAR_BASE_URL: "http://media.test:4300",
          LAR_GUEST_URL: "https://guest.test",
          CONVEX_PUBLIC_URL: "https://convex.test",
        }),
      ),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    );

    const site = Layer.effect(
      Site,
      HttpServer.addressFormattedWith((baseUrl) => Effect.succeed(Site.of({ baseUrl }))),
    );

    return site.pipe(Layer.provideMerge(server));
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)));

const postText = Effect.fn(function* (body: string, path: string = "/echo") {
  const { baseUrl } = yield* Site;

  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${baseUrl}${path}`).pipe(HttpClientRequest.bodyText(body)),
  ).pipe(Effect.orDie);

  return { status: response.status, headers: response.headers };
});

/** The status of a request of `bytes` with a length, at the door `host` names. */
const statusOf = Effect.fn(function* (
  method: "POST" | "PATCH",
  path: string,
  bytes: number,
  host: string = "media.test:4300",
) {
  const { baseUrl } = yield* Site;

  return yield* Effect.callback<number>((resume) => {
    const outgoing = nodeRequest(
      `${baseUrl}${path}`,
      { method, headers: { host, "content-length": String(bytes) } },
      (incoming) => {
        incoming.resume();
        incoming.on("end", () => {
          resume(Effect.succeed(incoming.statusCode ?? 0));
        });
      },
    );

    // A refused body is not read, so its connection may close while the rest of it is sent.
    outgoing.on("error", () => undefined);
    outgoing.end("a".repeat(bytes));
  });
});

/** Posts a chunked body with Node's client, which `fetch` cannot send without a stream. */
const postChunked = Effect.fn(function* (path: string = "/echo", bytes: number = 1024) {
  const { baseUrl } = yield* Site;

  return yield* Effect.callback<number | "reset">((resume) => {
    const outgoing = nodeRequest(`${baseUrl}${path}`, { method: "POST" }, (incoming) => {
      let length = "";

      incoming.setEncoding("utf8");
      incoming.on("data", (chunk: string) => {
        length += chunk;
      });
      incoming.on("end", () => {
        if (incoming.statusCode === 200 && length !== String(bytes)) {
          resume(Effect.die(new Error("The handler did not receive the full chunked body")));

          return;
        }

        resume(Effect.succeed(incoming.statusCode ?? 0));
      });
    });

    outgoing.on("error", (error) => {
      // NodeStream stops reading and destroys the stream once maxBytes is exceeded.
      if ("code" in error && error.code === "ECONNRESET") resume(Effect.succeed("reset"));
      else resume(Effect.die(error));
    });

    outgoing.write("a".repeat(bytes));
    outgoing.end();
  });
});

describe("hardening", () => {
  layer(siteLayer, { excludeTestServices: true })((served) => {
    served.effect("accepts bodies up to the cap and refuses larger or chunked ones", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* postText("{}")).status, 200);
        assert.strictEqual(
          (yield* postText("a".repeat(Hardening.MAX_REQUEST_BODY_BYTES))).status,
          200,
        );
        assert.strictEqual(
          (yield* postText("a".repeat(Hardening.MAX_REQUEST_BODY_BYTES + 1))).status,
          413,
        );
        assert.strictEqual(yield* postChunked(), 411);
      }),
    );

    served.effect("reads chunked MCP and registration POSTs within the household body limit", () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* postChunked("/api/oauth/register"), 200);
        assert.strictEqual(yield* postChunked("/mcp", Hardening.MAX_REQUEST_BODY_BYTES), 200);
        assert.include(
          [413, "reset"],
          yield* postChunked("/mcp", Hardening.MAX_REQUEST_BODY_BYTES + 1),
        );
      }),
    );

    served.effect("accepts an artwork upload up to its own cap, on its route only", () =>
      Effect.gen(function* () {
        const largest = "a".repeat(Hardening.MAX_ARTWORK_UPLOAD_BYTES);

        assert.strictEqual((yield* postText(largest, UPLOAD_PATH)).status, 200);
        assert.strictEqual((yield* postText(largest, `${UPLOAD_PATH}?from=web`)).status, 200);
        assert.strictEqual((yield* postText(`${largest}a`, UPLOAD_PATH)).status, 413);
        assert.strictEqual(yield* postChunked(UPLOAD_PATH), 411);

        const overCap = "a".repeat(Hardening.MAX_REQUEST_BODY_BYTES + 1);

        for (const path of ["/mcp", "/api/oauth/register", `/echo?path=${UPLOAD_PATH}`]) {
          assert.strictEqual((yield* postText(overCap, path)).status, 413);
        }
      }),
    );

    served.effect("takes a larger body only for a chunk of an upload, from the household", () =>
      Effect.gen(function* () {
        const upload = "/api/photos/uploads/u1";
        const larger = Hardening.MAX_REQUEST_BODY_BYTES + 1;

        assert.strictEqual(yield* statusOf("PATCH", upload, UPLOAD_CHUNK_BYTES), 200);
        assert.strictEqual(yield* statusOf("PATCH", upload, UPLOAD_CHUNK_BYTES + 1), 413);
        assert.strictEqual(yield* statusOf("PATCH", upload, larger, "guest.test"), 413);
        assert.strictEqual(yield* statusOf("POST", upload, larger), 413);
        assert.strictEqual(yield* statusOf("PATCH", "/echo", larger), 413);
      }),
    );

    served.effect("adds the security headers to answers and to refusals", () =>
      Effect.gen(function* () {
        const answered = yield* postText("{}");
        const refused = yield* postText("a".repeat(Hardening.MAX_REQUEST_BODY_BYTES + 1));

        for (const headers of [answered.headers, refused.headers]) {
          assert.strictEqual(headers["x-content-type-options"], "nosniff");
          assert.strictEqual(headers["referrer-policy"], "no-referrer");
          assert.strictEqual(headers["x-frame-options"], "DENY");
          assert.include(headers["content-security-policy"], "frame-ancestors 'none'");
        }
      }),
    );
  });

  it("allows scripts from this origin and the Cast SDK's, and connections to the configured Convex", () => {
    const policy = Hardening.contentSecurityPolicy({
      mediaBaseUrl: "http://nas:4300",
      convexPublicUrl: Option.some("https://convex.example/"),
      guestUrl: Option.none(),
    });

    assert.include(
      policy,
      "script-src 'self' www.gstatic.com/cv/js/sender/v1/ www.gstatic.com/cast/sdk/libs/sender/1.0/ www.gstatic.com/eureka/clank/;",
    );
    assert.include(
      policy,
      "connect-src 'self' http://nas:4300 https://convex.example wss://convex.example;",
    );
    assert.include(policy, "media-src 'self' blob: http://nas:4300;");
    assert.include(policy, "frame-src https://www.youtube-nocookie.com;");
    assert.notInclude(policy, "unsafe-eval");

    const open = Hardening.contentSecurityPolicy({
      mediaBaseUrl: "http://nas:4300",
      convexPublicUrl: Option.none(),
      guestUrl: Option.none(),
    });

    assert.include(open, "connect-src 'self' http://nas:4300 http: https: ws: wss:");
  });

  it("lets the page on the guest address reach Convex and media there", () => {
    const policy = Hardening.contentSecurityPolicy({
      mediaBaseUrl: "http://nas:4300",
      convexPublicUrl: Option.some("http://nas:4300/convex"),
      guestUrl: Option.some(Schema.decodeSync(MediaConfig.GuestUrl)("https://guests.example/")),
    });

    assert.include(
      policy,
      "connect-src 'self' http://nas:4300 http://nas:4300 ws://nas:4300 https://guests.example wss://guests.example;",
    );
    assert.include(policy, "media-src 'self' blob: http://nas:4300 https://guests.example;");
    assert.include(
      policy,
      "img-src 'self' data: blob: https://image.tmdb.org http://nas:4300 https://guests.example;",
    );
  });
});
