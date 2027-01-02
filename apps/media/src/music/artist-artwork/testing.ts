/**
 * Test fixtures for artist artwork unit tests: synthetic minimal PNG/JPEG/WebP binary headers
 * with arbitrary dimensions, a scoped local `node:http` provider stand-in server, and the client
 * under test over the guarded transport, which reaches that server at public-looking hosts.
 */
import { createServer } from "node:http";

import { Context, Duration, Effect, Layer, Schema } from "effect";
import { HttpClient } from "effect/http";

import * as GuardedClient from "../../http/guarded-client.ts";
import { USER_AGENT } from "../provider-http.ts";
import * as ArtistArtworkClient from "./provider-client.ts";

/** Builds a minimal PNG header with an IHDR chunk declaring `width` x `height`. */
export const fakePng = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);

  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);

  return bytes;
};

/** Builds a minimal JPEG with an APP0 segment and a SOF marker declaring `width` x `height`. */
export const fakeJpeg = (width: number, height: number, sofMarker = 0xc0): Uint8Array => {
  const bytes = new Uint8Array(2 + 8 + 11 + 2);
  const view = new DataView(bytes.buffer);

  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  view.setUint16(4, 6, false);
  bytes[10] = 0xff;
  bytes[11] = sofMarker;
  view.setUint16(12, 9, false);
  bytes[14] = 8;
  view.setUint16(15, height, false);
  view.setUint16(17, width, false);
  bytes[19] = 3;
  bytes[21] = 0xff;
  bytes[22] = 0xd9;

  return bytes;
};

/** Builds a minimal lossy WebP (`VP8 `) header declaring `width` x `height`. */
export const fakeWebpVp8 = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(30);
  const view = new DataView(bytes.buffer);

  bytes.set(Buffer.from("RIFF", "ascii"), 0);
  view.setUint32(4, 22, true);
  bytes.set(Buffer.from("WEBP", "ascii"), 8);
  bytes.set(Buffer.from("VP8 ", "ascii"), 12);
  view.setUint32(16, 10, true);
  bytes[20] = 0x10;
  bytes[23] = 0x9d;
  bytes[24] = 0x01;
  bytes[25] = 0x2a;
  view.setUint16(26, width & 0x3fff, true);
  view.setUint16(28, height & 0x3fff, true);

  return bytes;
};

/** Builds a minimal lossless WebP (`VP8L`) header declaring `width` x `height`. */
export const fakeWebpVp8l = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(25);
  const view = new DataView(bytes.buffer);

  bytes.set(Buffer.from("RIFF", "ascii"), 0);
  view.setUint32(4, 17, true);
  bytes.set(Buffer.from("WEBP", "ascii"), 8);
  bytes.set(Buffer.from("VP8L", "ascii"), 12);
  view.setUint32(16, 5, true);
  bytes[20] = 0x2f;
  const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;

  view.setUint32(21, bits, true);

  return bytes;
};

/** Builds a minimal extended WebP (`VP8X`) header declaring `width` x `height`. */
export const fakeWebpVp8x = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(30);
  const view = new DataView(bytes.buffer);

  bytes.set(Buffer.from("RIFF", "ascii"), 0);
  view.setUint32(4, 22, true);
  bytes.set(Buffer.from("WEBP", "ascii"), 8);
  bytes.set(Buffer.from("VP8X", "ascii"), 12);
  view.setUint32(16, 10, true);
  const w = width - 1;
  const h = height - 1;

  bytes[24] = w & 0xff;
  bytes[25] = (w >>> 8) & 0xff;
  bytes[26] = (w >>> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >>> 8) & 0xff;
  bytes[29] = (h >>> 16) & 0xff;

  return bytes;
};

/** One HTTP request recorded by `fakeProviderServer`. */
export interface FakeProviderRequest {
  /** The host and port it was sent to. */
  readonly host: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly userAgent: string | undefined;
}

/** One HTTP reply returned by a `fakeProviderServer` handler. */
export interface FakeProviderReply {
  readonly status: number;
  readonly body: string | Uint8Array;
  readonly contentType?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Builds a JSON reply for `fakeProviderServer`. */
export const jsonReply = (
  status: number,
  value: Schema.Json,
  headers: Readonly<Record<string, string>> = {},
): FakeProviderReply => ({
  status,
  body: JSON.stringify(value),
  contentType: "application/json",
  headers,
});

/** Builds a binary image reply for `fakeProviderServer`. */
export const imageReply = (bytes: Uint8Array, contentType = "image/jpeg"): FakeProviderReply => ({
  status: 200,
  body: bytes,
  contentType,
});

/** The host a `fakeProviderServer` is at, with a public address as far as the guard can tell. */
const PROVIDER_HOST = "provider.test";

/** A host with a private address, which the guard must refuse. */
export const PRIVATE_HOST = "private.test";

const ADDRESSES = new Map([
  [PROVIDER_HOST, "8.8.8.8"],
  [PRIVATE_HOST, "192.168.0.1"],
]);

const guarded = GuardedClient.guardedLookup((host, _options, done) => {
  const address = ADDRESSES.get(host);

  if (address === undefined) done(new Error("Unknown host"), []);
  else done(null, [{ address, family: 4 }]);
});

const loopback = GuardedClient.layerWith((host, options, done) =>
  guarded(host, options, (error) => {
    if (error !== null) {
      done(error, "");

      return;
    }

    if (options.all === true) {
      done(null, [{ address: "127.0.0.1", family: 4 }]);

      return;
    }

    done(null, "127.0.0.1", 4);
  }),
);

/** The client over the guarded transport, asking the `fakeProviderServer` at `serverUrl`. */
export const makeTestClient = Effect.fnUntraced(function* (
  serverUrl: string,
  overrides: Partial<ArtistArtworkClient.Options> = {},
) {
  const transport = yield* Layer.build(loopback);

  return yield* ArtistArtworkClient.make({
    deezerBaseUrl: `${serverUrl}/deezer`,
    musicBrainzBaseUrl: `${serverUrl}/mb`,
    wikidataBaseUrl: `${serverUrl}/wd`,
    wikimediaBaseUrl: `${serverUrl}/wm`,
    audioDbBaseUrl: `${serverUrl}/audiodb`,
    fanartBaseUrl: `${serverUrl}/fanart`,
    userAgent: USER_AGENT,
    deezerGap: Duration.millis(5),
    musicBrainzGap: Duration.millis(5),
    wikimediaGap: Duration.millis(5),
    audioDbGap: Duration.millis(5),
    fanartGap: Duration.millis(5),
    timeout: Duration.seconds(10),
    failurePause: Duration.millis(100),
    maxFailurePause: Duration.seconds(30),
    maxJsonBytes: 1024 * 1024,
    maxImageBytes: 12 * 1024 * 1024,
    ...overrides,
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, Context.get(transport, HttpClient.HttpClient)),
  );
});

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }));

/** Starts a local `node:http` server on an ephemeral loopback port for the current scope. */
export const fakeProviderServer = (handler: (request: FakeProviderRequest) => FakeProviderReply) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: Array<FakeProviderRequest> = [];

      const server = createServer((incoming, outgoing) => {
        const url = new URL(incoming.url ?? "/", "http://fake");

        const request: FakeProviderRequest = {
          host: incoming.headers.host ?? "",
          path: url.pathname,
          params: Object.fromEntries(url.searchParams),
          userAgent: incoming.headers["user-agent"],
        };

        requests.push(request);

        const reply = handler(request);

        outgoing.writeHead(reply.status, {
          "content-type": reply.contentType ?? "application/json",
          ...reply.headers,
        });
        outgoing.end(reply.body);
      });

      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });

      const { port } = decodeAddress(server.address());

      return {
        server,
        url: `http://${PROVIDER_HOST}:${String(port)}`,
        requests: () => [...requests],
      };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => {
              resolve();
            });
          }),
      ),
  );
