import { TICKET_PARAM } from "@lar-media/contracts/ticket";
import { Effect, Layer, Redacted, Result, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse as Response } from "effect/http";

import { doorOf } from "../../http/doors.ts";
import * as MediaConfig from "../../media-config.ts";
import * as Feeds from "./feeds.ts";
import * as Gate from "./gate.ts";
import * as Hls from "./hls.ts";
import * as Listeners from "./listeners.ts";
import { type RadioError } from "./source.ts";

const headers = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const status = {
  blocked: 403,
  dead: 502,
  "geo-blocked": 451,
  drm: 415,
  timeout: 504,
  unsupported: 415,
  "invalid-playlist": 422,
  capacity: 429,
  gone: 410,
  unavailable: 503,
} satisfies Record<RadioError["reason"], number>;

const text = (code: number, message: string) => Response.text(message, { status: code, headers });

type Route = "stream" | "metadata" | "test" | "hls";

const prefix = "/media/radio/:stationId";

/** Authorize each listener independently, including every HLS subrequest. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const config = yield* MediaConfig.Service;
    const gate = yield* Gate.Service;
    const listeners = yield* Listeners.make;
    const feeds = yield* Feeds.make;
    const hls = yield* Hls.make;

    const handle = (route: Route) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        if (doorOf(request.headers["host"], config).kind === "guest") return text(404, "Not found");

        if (request.method !== "GET") return text(405, "Use GET");

        const { stationId = "", id = "" } = yield* HttpRouter.params;
        const params = new URL(request.url, "http://media.invalid").searchParams;
        const raw = params.get(TICKET_PARAM);

        if (raw === null || raw === "") return text(401, "Ticket required");

        if (params.size !== 1 || !/^[a-z0-9]{1,64}$/u.test(stationId)) {
          return text(400, "Expected a station ID and one ticket");
        }

        const ticket = Redacted.make(raw);

        const playing =
          route === "stream" || route === "hls" ? yield* listeners.playing(ticket) : undefined;

        const admitted = yield* Effect.result(
          gate.admit(
            ticket,
            stationId,
            route === "test" ? "radiotest" : "radio",
            playing?.admission,
          ),
        );

        if (Result.isFailure(admitted)) {
          if (admitted.failure === "session_ended") return text(410, "gone");

          if (admitted.failure === "session_unavailable") return text(503, "unavailable");

          return text(401, "Invalid ticket");
        }

        if (route === "hls" && (playing === undefined || !/^[a-f0-9]{64}$/u.test(id))) {
          return text(410, "gone");
        }

        const { access, retain } = yield* listeners.join(
          admitted.success,
          stationId,
          route === "metadata",
          playing,
        );

        const payload = (part: Hls.Payload) =>
          Response.stream(Stream.make(part.bytes).pipe(Stream.interruptWhen(access.ended)), {
            contentType: part.contentType,
            headers,
          });

        if (route === "hls") {
          return payload(
            yield* hls.child(stationId, access.url, id, ticket).pipe(Effect.raceFirst(access.gone)),
          );
        }

        const feed = yield* feeds
          .listen(stationId, access.url, route)
          .pipe(Effect.raceFirst(access.gone));

        if (feed.kind === "hls") {
          if (route === "metadata") return Response.empty({ status: 204, headers });

          const root = yield* hls
            .root(stationId, access.url, feed.manifest, ticket)
            .pipe(Effect.raceFirst(access.gone));

          if (route === "test")
            return Response.jsonUnsafe({ contentType: root.contentType }, { headers });

          yield* retain(ticket, hls.hold(stationId));

          return payload(root);
        }

        if (playing !== undefined) return text(410, "gone");

        if (route === "test")
          return Response.jsonUnsafe({ contentType: feed.contentType }, { headers });

        return Response.stream(
          feed.body.pipe(
            Stream.interruptWhen(access.ended),
            Stream.catchTag("RadioError", () => Stream.empty),
          ),
          {
            contentType: feed.contentType,
            headers,
          },
        );
      }).pipe(
        Effect.catchTag("RadioError", (error) =>
          Effect.succeed(text(status[error.reason], error.reason)),
        ),
      );

    yield* router.add("*", `${prefix}/stream`, handle("stream"));
    yield* router.add("*", `${prefix}/metadata`, handle("metadata"));
    yield* router.add("*", `${prefix}/test`, handle("test"));
    yield* router.add("*", `${prefix}/hls/:id`, handle("hls"));
  }),
);
