import { lookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";

import { NodeHttpClient } from "@effect/platform-node";
import { Effect, Exit, Layer, Predicate, Scope, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientResponse } from "effect/http";

import { readPlaylist } from "./playlists.ts";
import { publicTarget, type Resolve } from "./public-target.ts";
import { sniff } from "./sniff.ts";
import { RadioError, Service, type Interface, type Source } from "./source.ts";

const MAX_HOPS = 6;

const TIMEOUT = "15 seconds";

const expired = () => new RadioError({ reason: "timeout" });

const mediaTypes = new Map([
  ["audio/mpeg", "audio/mpeg"],
  ["audio/mp3", "audio/mpeg"],
  ["audio/x-mp3", "audio/mpeg"],
  ["audio/aac", "audio/aac"],
  ["audio/aacp", "audio/aac"],
  ["audio/x-aac", "audio/aac"],
]);

const segmentTypes = new Set(["audio/mp4", "video/mp4", "video/mp2t", "application/octet-stream"]);

const playlistPath = /\.(?:m3u8?|pls|asx)$/iu;

const playlistMime = /(?:mpegurl|x-scpls|x-ms-asf|x-ms-asx|x-m3u|text\/plain|xml)$/u;

const headers = (response: HttpClientResponse.HttpClientResponse) => {
  const encoding = response.headers["content-encoding"];

  if (encoding !== undefined && encoding.toLowerCase() !== "identity") return null;

  return (
    response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ??
    "application/octet-stream"
  );
};

const sourceOf = Effect.fnUntraced(function* (
  response: HttpClientResponse.HttpClientResponse,
  url: URL,
  mode: Parameters<Interface["open"]>[1],
  validate: Interface["validate"],
) {
  const unsupported = new RadioError({ reason: "unsupported" });
  const mime = headers(response);

  if (mime === null) return yield* unsupported;

  const body = response.stream.pipe(
    Stream.mapError(() => new RadioError({ reason: "dead" })),
    Stream.timeoutOrElse({ duration: TIMEOUT, orElse: () => Stream.fail(expired()) }),
  );

  const source: Source = { url: url.href, contentType: mime, metaint: null, body };

  if (mode === "artwork") return source;

  if (mode === "manifest") return { ...source, contentType: "application/vnd.apple.mpegurl" };

  const audio = mediaTypes.get(mime);
  const playlist = playlistPath.test(url.pathname) || playlistMime.test(mime);

  if (mode === "segment") {
    if (playlist || (audio === undefined && !segmentTypes.has(mime))) return yield* unsupported;

    const { stream, playlist: disguised } = yield* sniff(body, null);

    if (disguised) return yield* unsupported;

    return { ...source, contentType: audio ?? mime, body: stream };
  }

  if (playlist) return yield* readPlaylist(source, validate);

  if (audio === undefined) return yield* unsupported;

  const interval = response.headers["icy-metaint"];
  const metaint = interval === undefined ? null : Number(interval);

  if (interval !== undefined && (!/^\d{1,9}$/u.test(interval) || metaint === 0))
    return yield* unsupported;

  const { stream, playlist: disguised } = yield* sniff(body, metaint);

  if (disguised) {
    if (metaint !== null) return yield* unsupported;

    return yield* readPlaylist({ ...source, body: stream }, validate);
  }

  return { ...source, contentType: audio, metaint, body: stream };
});

const classify = (status: number): RadioError["reason"] => {
  if (status === 403 || status === 451) return "geo-blocked";

  if (status === 401 || status === 402) return "blocked";

  if (status === 408 || status === 504) return "timeout";

  return "dead";
};

type Agent = (
  lookup: LookupFunction,
) => Effect.Effect<NodeHttpClient.HttpAgent["Service"], never, Scope.Scope>;

/** A fresh socket at each hop. Neither the request URL nor response headers enter HTTP spans. */
export const layerWith = (
  resolve: Resolve,
  agentFor: Agent,
  blockedOrigins: ReadonlyArray<string> = [],
): Layer.Layer<Service> => {
  const validate: Interface["validate"] = (url) =>
    publicTarget(resolve, url, blockedOrigins).pipe(
      Effect.timeoutOrElse({ duration: TIMEOUT, orElse: () => Effect.fail(expired()) }),
      Effect.asVoid,
    );

  const open: Interface["open"] = Effect.fn("Radio.open")(
    function* (initial, mode) {
      const scope = yield* Effect.scope;
      let next = initial;

      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const target = yield* publicTarget(resolve, next, blockedOrigins);
        const connection = yield* Scope.fork(scope);

        const client = yield* Effect.provideServiceEffect(
          NodeHttpClient.makeNodeHttp,
          NodeHttpClient.HttpAgent,
          agentFor(target.lookup),
        ).pipe(Scope.provide(connection));

        const request = HttpClientRequest.get(target.url.href, {
          headers: mode === "station" ? { "icy-metadata": "1" } : {},
        });

        const response = yield* HttpClient.withScope(client)
          .execute(request)
          .pipe(
            Scope.provide(connection),
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.mapError(() => new RadioError({ reason: "dead" })),
          );

        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers["location"];
          const redirect = location === undefined ? null : URL.parse(location, target.url);

          if (redirect === null) return yield* new RadioError({ reason: "dead" });

          next = redirect.href;
        } else {
          if (response.status !== 200)
            return yield* new RadioError({ reason: classify(response.status) });

          const result = yield* sourceOf(response, target.url, mode, validate).pipe(
            Scope.provide(connection),
          );

          if (!Predicate.isString(result)) return result;

          next = result;
        }

        yield* Scope.close(connection, Exit.void);
      }

      return yield* new RadioError({ reason: "invalid-playlist" });
    },
    (effect) =>
      effect.pipe(
        Effect.timeoutOrElse({ duration: TIMEOUT, orElse: () => Effect.fail(expired()) }),
      ),
  );

  return Layer.succeed(Service, Service.of({ open, validate }));
};

/** Production radio transport. The scoped Node client follows no redirects automatically. */
export const layer = (blockedOrigins: ReadonlyArray<string>): Layer.Layer<Service> =>
  layerWith(
    (host) => lookup(host, { all: true }),
    (guard) => NodeHttpClient.makeAgent({ keepAlive: false, lookup: guard }),
    blockedOrigins,
  );
