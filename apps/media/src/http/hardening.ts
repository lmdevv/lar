/**
 * Limits and headers every response carries. Request bodies are capped before anything reads
 * them: Effect reads a body whole and has no limit by default, and the playback routes take JSON
 * from callers that have not proven anything yet. Node enforces declared lengths. Two bodies may
 * be larger: an artwork upload, and a chunk of a photo upload at the household's address. That one may
 * have any size, since its route reads it as it arrives, and only once it fits the caller's upload.
 * Household MCP clients can also stream a POST with the same byte limit.
 * Responses carry a content security policy and the usual hardening headers; the policy matters for
 * the web app this service serves, whose auth tokens live in `localStorage`, and for library-sourced
 * bytes such as SVG artwork.
 */
import { ARTIST_ARTWORK_BASE64_MAX, mediaCommands } from "@lar-media/contracts/media-commands";
import {
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_TOKEN_PATH,
} from "@lar-media/contracts/mcp-oauth";
import { PHOTO_UPLOADS_PATH } from "@lar-media/contracts/photo-uploads";
import { Brand, Effect, Layer, Option, Result, Schema } from "effect";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as MediaConfig from "../media-config.ts";
import { doorOf } from "./doors.ts";

const CHUNKED_POST_PATHS: ReadonlySet<string> = new Set([
  "/mcp",
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
  OAUTH_REVOKE_PATH,
]);

/**
 * The largest request body a route accepts, besides an artwork upload and a chunk of a photo
 * upload; control and command bodies are a few kilobytes.
 */
export const MAX_REQUEST_BODY_BYTES = 128 * 1024;

/**
 * The largest artwork upload: the image in base64 and the JSON around it. The route reads the body
 * only for a signed-in person who may edit music, so nobody else can make the service hold one.
 */
export const MAX_ARTWORK_UPLOAD_BYTES = ARTIST_ARTWORK_BASE64_MAX + 4 * 1024;

const ARTWORK_UPLOAD = mediaCommands["artistArtwork.upload"].route;

const pathOf = (request: HttpServerRequest.HttpServerRequest): string =>
  request.url.split("?", 1)[0] ?? "";

type BodyLimit = NonNullable<typeof HttpIncomingMessage.MaxBodySize.Service>;

const bodyLimit = Brand.check<BodyLimit>(Schema.isGreaterThanOrEqualToBigInt(0n))(
  BigInt(MAX_REQUEST_BODY_BYTES),
);

const refuse = (status: 411 | 413, message: string) =>
  Option.some(
    HttpServerResponse.text(message, { status, headers: { "cache-control": "no-store" } }),
  );

/** The most bytes the body of a request may have. */
const bodyMax = (
  request: HttpServerRequest.HttpServerRequest,
  addresses: Parameters<typeof doorOf>[1],
): number => {
  const { method, url, headers } = request;

  if (method === ARTWORK_UPLOAD.method && pathOf(request) === ARTWORK_UPLOAD.path) {
    return MAX_ARTWORK_UPLOAD_BYTES;
  }

  return method === "PATCH" &&
    url.startsWith(`${PHOTO_UPLOADS_PATH}/`) &&
    doorOf(headers["host"], addresses).kind === "household"
    ? Number.MAX_SAFE_INTEGER
    : MAX_REQUEST_BODY_BYTES;
};

const bodyRefusal = ({ headers }: HttpServerRequest.HttpServerRequest, max: number) => {
  if (headers["transfer-encoding"] !== undefined) {
    return refuse(411, "Send request bodies with a Content-Length");
  }

  const declared = Number(headers["content-length"] ?? "0");

  return Number.isFinite(declared) && declared <= max
    ? Option.none()
    : refuse(413, "The request body is too large");
};

/**
 * The folders Google serves the Cast sender SDK from (`apps/web/movies/src/casting/cast-sdk.ts`):
 * the loader, the framework, and the platform scripts it picks. The image's Caddyfile allows the
 * same folders for the music client, which casts too. Only these, not the whole host, since
 * `www.gstatic.com` also serves script gadgets (old AngularJS bundles) that would turn any HTML
 * injection into script. No scheme: the loader fetches the rest protocol-relative, so a page
 * served over HTTP fetches them over HTTP, and an HTTPS page only over HTTPS.
 */
const CAST_SDK_SOURCES = [
  "www.gstatic.com/cv/js/sender/v1/",
  "www.gstatic.com/cast/sdk/libs/sender/1.0/",
  "www.gstatic.com/eureka/clank/",
].join(" ");

const socketOrigin = (origin: URL): string =>
  `${origin.protocol === "https:" ? "wss:" : "ws:"}//${origin.host}`;

const YOUTUBE_EMBED_ORIGIN = "https://www.youtube-nocookie.com";

/**
 * The content security policy for the web app. Scripts come only from this origin (the theme
 * script is a file, not inline) and from the `www.gstatic.com` folders the player loads Google's
 * Cast sender SDK from in Chromium browsers. Styles allow inline `style` attributes and injected
 * `<style>` tags, which the UI kit's toasts and popovers use. The app talks to Convex over HTTP
 * and WebSockets and to this service, plays media from this service and from `blob:` URLs (MSE),
 * and shows TMDB posters while fixing a match. The only frames it embeds are YouTube trailers, from
 * the privacy-enhanced `youtube-nocookie.com` player. Without the public Convex URL the policy
 * allows any HTTP or WebSocket endpoint, which still keeps foreign scripts out. On the guest
 * address (`doors.ts`) the page talks to Convex and this service there, so the policy allows that
 * origin and its WebSockets too.
 */
export const contentSecurityPolicy = (
  config: Pick<MediaConfig.Interface, "mediaBaseUrl" | "convexPublicUrl" | "guestUrl">,
): string => {
  const media = new URL(config.mediaBaseUrl).origin;

  const guest = Option.match(config.guestUrl, {
    onNone: () => [],
    onSome: (url) => [url, socketOrigin(new URL(url))],
  });

  const convex = Option.match(config.convexPublicUrl, {
    onNone: () => ["http:", "https:", "ws:", "wss:"],
    onSome: (url) => {
      const origin = new URL(url);

      return [origin.origin, socketOrigin(origin)];
    },
  });

  const served = [media, ...Option.toArray(config.guestUrl)].join(" ");

  return [
    "default-src 'self'",
    `script-src 'self' ${CAST_SDK_SOURCES}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: https://image.tmdb.org ${served}`,
    `media-src 'self' blob: ${served}`,
    "font-src 'self' data:",
    `connect-src 'self' ${media} ${[...convex, ...guest].join(" ")}`,
    "worker-src 'self' blob:",
    `frame-src ${YOUTUBE_EMBED_ORIGIN}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
};

const securityHeaders = (policy: string) => ({
  "content-security-policy": policy,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
});

/**
 * Caps request bodies and adds the security headers to every route, including the HttpApi. A route
 * that serves files no one checked, such as people's photos, keeps the stricter policy it set.
 */
export const layer: Layer.Layer<never, never, HttpRouter.HttpRouter | MediaConfig.Service> =
  Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* MediaConfig.Service;
      const headers = securityHeaders(contentSecurityPolicy(config));

      return HttpRouter.middleware(
        (httpEffect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;

            if (
              request.method === "POST" &&
              request.headers["transfer-encoding"]?.trim().toLowerCase() === "chunked" &&
              CHUNKED_POST_PATHS.has(pathOf(request)) &&
              doorOf(request.headers["host"], config).kind === "household"
            ) {
              // Executor streams its POSTs. Node caches this bounded read for the route's request.text.
              const body = yield* Effect.result(
                Effect.provideService(
                  request.arrayBuffer,
                  HttpIncomingMessage.MaxBodySize,
                  bodyLimit,
                ),
              );

              if (Result.isFailure(body)) {
                return HttpServerResponse.text("Cannot read the request within the body limit", {
                  status: 413,
                  headers: { "cache-control": "no-store" },
                });
              }

              return yield* httpEffect;
            }

            const refused = bodyRefusal(request, bodyMax(request, config));

            return Option.isSome(refused) ? refused.value : yield* httpEffect;
          }).pipe(
            Effect.map((response) =>
              HttpServerResponse.setHeaders(response, {
                ...headers,
                "content-security-policy":
                  response.headers["content-security-policy"] ?? headers["content-security-policy"],
              }),
            ),
          ),
        { global: true },
      );
    }),
  );
