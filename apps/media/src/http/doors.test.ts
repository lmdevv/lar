import { request as nodeRequest } from "node:http";

import { assert, describe, it, layer } from "@effect/vitest";
import { ClientConfigResponse, NegotiateResponse } from "@lar-media/contracts/media-playback";
import type { ClientCapabilities } from "@lar-media/contracts/media-playback";
import { Effect, Option, Schema } from "effect";

import packageJson from "../../package.json" with { type: "json" };
import * as MediaConfig from "../media-config.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { signTestToken } from "../testing/test-tokens.ts";
import { doorOf } from "./doors.ts";

const GUEST_URL = "https://guests.example.net";

const guestUrl = Schema.decodeSync(MediaConfig.GuestUrl)(GUEST_URL);

const addresses = { mediaBaseUrl: "http://media.lan:8080", guestUrl: Option.some(guestUrl) };

describe("which door a request came in at", () => {
  it("is the guest door only for the guest address's host, whatever its port or case", () => {
    for (const host of ["guests.example.net", "guests.example.net:443", "Guests.Example.NET"]) {
      assert.deepStrictEqual(doorOf(host, addresses), { kind: "guest", baseUrl: GUEST_URL }, host);
    }

    for (const host of ["media.lan:8080", "guests.example.net.evil"]) {
      assert.deepStrictEqual(
        doorOf(host, addresses),
        { kind: "household", baseUrl: "http://media.lan:8080" },
        host,
      );
    }

    assert.strictEqual(doorOf(undefined, addresses).kind, "household");
  });

  it("is the guest door for the guest host written with DNS's root dot, and only one", () => {
    for (const host of ["guests.example.net.", "guests.example.net.:443", "GUESTS.example.net."]) {
      assert.deepStrictEqual(doorOf(host, addresses), { kind: "guest", baseUrl: GUEST_URL }, host);
    }

    for (const host of ["guests.example.net..", "media.lan."]) {
      assert.strictEqual(doorOf(host, addresses).kind, "household", host);
    }

    assert.strictEqual(
      doorOf("guests.example.net.", {
        mediaBaseUrl: "https://guests.example.net.:8443",
        guestUrl: Option.some(guestUrl),
      }).kind,
      "household",
    );
  });

  it("is the household's for every request when the install has no guest address", () => {
    assert.deepStrictEqual(
      doorOf("guests.example.net", { ...addresses, guestUrl: Option.none() }),
      { kind: "household", baseUrl: "http://media.lan:8080" },
    );
  });

  it("is the household's when the guest address shares the household's host", () => {
    const sameHost = {
      mediaBaseUrl: "https://guests.example.net:8443",
      guestUrl: Option.some(guestUrl),
    };

    assert.strictEqual(doorOf("guests.example.net", sameHost).kind, "household");
  });
});

const browser: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: false,
  mse: true,
};

interface Answer {
  readonly status: number;
  readonly text: string;
}

/**
 * One request to the test server naming `host` in its `Host` header, as Caddy passes each door's
 * requests on, with `json` as its body when given. Node's own client, since `fetch` always sends
 * the URL's host.
 */
const send = (
  path: string,
  host: string,
  json?: string,
): Effect.Effect<Answer, never, MediaTestServer.Service> =>
  Effect.gen(function* () {
    const server = yield* MediaTestServer.Service;

    const headers =
      json === undefined
        ? { host }
        : {
            host,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(json)),
          };

    return yield* Effect.callback<Answer>((resume) => {
      const outgoing = nodeRequest(
        `${server.baseUrl}${path}`,
        { method: json === undefined ? "GET" : "POST", headers },
        (incoming) => {
          let text = "";

          incoming.on("data", (chunk: Buffer) => {
            text += chunk.toString("utf8");
          });
          incoming.on("end", () => {
            resume(Effect.succeed({ status: incoming.statusCode ?? 0, text }));
          });
        },
      );

      outgoing.on("error", (error) => resume(Effect.die(error)));
      outgoing.end(json);
    });
  });

const decodeNegotiation = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(NegotiateResponse)),
);

const decodeClientConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(ClientConfigResponse));

describe("answers at each door", () => {
  layer(
    MediaTestServer.layer({
      LAR_BASE_URL: "http://media.test",
      LAR_GUEST_URL: GUEST_URL,
      CONVEX_PUBLIC_URL: "http://media.test/convex",
      WEB_DIST_DIR: "/nonexistent/web",
    }),
    { excludeTestServices: true, timeout: "120 seconds" },
  )((served) => {
    served.effect(
      "gives a guest's player stream URLs on the guest address, and the household's on its",
      () =>
        Effect.gen(function* () {
          const server = yield* MediaTestServer.Service;
          const { library } = yield* FixtureWorkspace.Service;
          const fileId = server.fileId("movies", library.directMovie);
          const token = signTestToken({ fid: fileId, sid: "doors" });
          const ticket = encodeURIComponent(token);

          const urlAt = Effect.fn(function* (host: string) {
            const answered = yield* send(
              "/api/playback/negotiate",
              host,
              JSON.stringify({ token, capabilities: browser }),
            );

            assert.strictEqual(answered.status, 200, answered.text);

            return (yield* decodeNegotiation(answered.text).pipe(Effect.orDie)).url;
          });

          assert.strictEqual(
            yield* urlAt("guests.example.net"),
            `${GUEST_URL}/media/direct/${fileId}?token=${ticket}`,
          );
          assert.strictEqual(
            yield* urlAt("media.test"),
            `http://media.test/media/direct/${fileId}?token=${ticket}`,
          );
        }),
    );

    served.effect("tells an app on the guest address to reach the core and movies there", () =>
      Effect.gen(function* () {
        const configAt = Effect.fn(function* (host: string) {
          const answered = yield* send("/api/client-config", host);

          assert.strictEqual(answered.status, 200, answered.text);

          return yield* decodeClientConfig(answered.text).pipe(Effect.orDie);
        });

        assert.deepStrictEqual(yield* configAt("guests.example.net"), {
          release: packageJson.version,
          convexUrl: `${GUEST_URL}/convex`,
          moviesUrl: `${GUEST_URL}/movies`,
        });
        assert.deepStrictEqual(yield* configAt("media.test"), {
          release: packageJson.version,
          convexUrl: "http://media.test/convex",
          moviesUrl: "http://media.test/movies",
        });
      }),
    );
  });
});
