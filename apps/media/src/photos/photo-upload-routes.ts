/**
 * The routes a client uploads photos through (`@lar-media/contracts/photo-uploads`), for a session
 * with `photos:edit` at the household's address. The guest address has none of them.
 *
 * One request may bring gigabytes, so its body is read as it arrives, and never held. A refusal comes
 * before the body does. While it comes, the request ends when it stands still, when the session ends,
 * and when the disk has no more room, and what came until then is kept.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import { NodeHttpServerRequest } from "@effect/platform-node";
import { InvalidArgs, NotFound, Unauthenticated } from "@lar-media/contracts/errors";
import {
  PHOTO_UPLOADS_PATH,
  PhotoFile,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_FROM_PARAM,
  UPLOAD_OFFSET_HEADER,
  type UploadCancel,
  type UploadProgress,
  type UploadStart,
  photoUploadPath,
} from "@lar-media/contracts/photo-uploads";
import { Bytes } from "@lar-media/contracts/units";
import type { CallError } from "@lar-media/sdk/effect";
import { Duration, Effect, Layer, Match, Schema, type Scope, Stream, flow } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { bearerOf, bodyDecoder, failureResponse } from "../http/command-routes.ts";
import { doorOf } from "../http/doors.ts";
import { retryAfter } from "../http/rate-limit.ts";
import { arriving } from "../http/request-body.ts";
import { liftRequestTime } from "../http/request-time.ts";
import * as MediaConfig from "../media-config.ts";
import * as PhotoGate from "./photo-gate.ts";
import * as PhotoUploads from "./photo-uploads.ts";
import {
  draftOf,
  endsFile,
  resumableAt,
  saysBody,
  speaksDraft,
  uploadState,
} from "./resumable-draft.ts";

/** How long a chunk may stand still before the server keeps what came and closes it. */
const CHUNK_IDLE = Duration.seconds(30);

/** How long a client may go on sending a chunk of the usual size that the server does not take. */
const DISCARD_WITHIN = Duration.minutes(5);

/** How long it may go on with a longer one. */
const DISCARD_LONG_WITHIN = Duration.seconds(5);

/** How long another request usually holds an upload. */
const BUSY_SECONDS = 1;

/** The rest of a chunk did not come. Its client is most likely gone; one that is not goes on. */
class ChunkCutOff extends Schema.TaggedError<ChunkCutOff, { readonly brand: unique symbol }>()(
  "ChunkCutOff",
  {},
) {}

type RouteError = PhotoUploads.UploadError | ChunkCutOff | CallError;

const refusal = (status: number, body: Schema.Json) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { "cache-control": "no-store" } });

const unwritten = refusal(500, {
  code: "internal",
  message: "The server could not write to its photos folder",
});

/**
 * An error's answer. None names the file, its folder, or whose vault it is. Of those with status 507
 * only a full disk is `rate_limited`: a smaller file may fit.
 */
const refusalOf = Match.type<RouteError>().pipe(
  Match.tags({
    UploadBusy: ({ message }) =>
      retryAfter(refusal(423, { code: "conflict", message }), BUSY_SECONDS),
    UploadMoved: ({ message, offset }) => refusal(409, { code: "conflict", message, offset }),
    UploadTaken: ({ message, offset }) => refusal(409, { code: "conflict", message, offset }),
    UploadDiffers: ({ message }) => refusal(422, { code: "invalid_args", message }),
    UploadsFull: ({ message }) => refusal(507, { code: "rate_limited", message }),
    WrongPhotosFolder: ({ message }) => refusal(507, { code: "internal", message }),
    UploadsApart: ({ message }) => refusal(507, { code: "internal", message }),
    ChunkCutOff: () =>
      refusal(408, { code: "internal", message: "The rest of the chunk did not arrive in time" }),
    NotAPhotoFolder: () => unwritten,
    PhotoStoreFailed: () => unwritten,
  }),
  Match.orElse(failureResponse),
);

const decodeOffset = Schema.decodeUnknownEffect(
  Schema.String.check(Schema.isPattern(/^\d+$/u)).pipe(
    Schema.decodeTo(Schema.FiniteFromString),
    Schema.decodeTo(Bytes),
  ),
);

/** Which byte of the file a resumable upload starts at: the first, unless its address says another. */
const fromOf = (request: HttpServerRequest.HttpServerRequest) => {
  const from = new URL(request.url, "http://media.invalid").searchParams.get(UPLOAD_FROM_PARAM);

  return decodeOffset(from ?? "0").pipe(
    Effect.mapError(
      () =>
        new InvalidArgs({ message: `Say in ${UPLOAD_FROM_PARAM} which byte the rest starts at` }),
    ),
  );
};

/** A chunk as it arrives, which fails when it stops short or stands still. */
const chunkOf = (incoming: IncomingMessage): Stream.Stream<Uint8Array, ChunkCutOff> =>
  arriving(incoming).pipe(
    Stream.mapError(() => new ChunkCutOff()),
    Stream.timeoutOrElse({
      duration: CHUNK_IDLE,
      orElse: () => Stream.fail(new ChunkCutOff()),
    }),
  );

const closed = (incoming: IncomingMessage) => Effect.sync(() => incoming.socket.destroy());

/**
 * Lets what is left of a refused chunk go by, for as long as `scope`, while its answer `outgoing` is
 * sent. A client that is still sending when the connection closes may never see the answer, so the
 * connection stays open, also for a client that asked for its end: for a chunk of the usual size
 * while it moves, within some minutes, and for a longer one for a few seconds.
 */
const letGoBy = (
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  length: number,
  scope: Scope.Scope,
) =>
  Effect.suspend(() => {
    if (incoming.readableEnded) return Effect.void;

    outgoing.shouldKeepAlive = true;
    // Node throws the body of a request away by itself once its answer has ended and nobody has read
    // from it, and whether it still moves could then not be seen.
    incoming.read();

    return Stream.runDrain(chunkOf(incoming)).pipe(
      Effect.timeout(length > UPLOAD_CHUNK_BYTES ? DISCARD_LONG_WITHIN : DISCARD_WITHIN),
      Effect.catch(() => closed(incoming)),
      Effect.forkIn(scope),
    );
  });

/**
 * Closes the connection without an answer. A client of the draft then resumes by itself, where an
 * answer would end its upload.
 */
const hangUp = (incoming: IncomingMessage) => closed(incoming).pipe(Effect.andThen(Effect.never));

/** Closes the connection too when the server stops, where the client would get a 503. */
const hangsUpAtStop =
  (incoming: IncomingMessage) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.onInterrupt(work, () => closed(incoming));

const logged = Effect.logWarning("PhotoUploadRoutes.store_failed");

const responseTo = (answer: UploadStart | UploadProgress | UploadCancel) =>
  HttpServerResponse.jsonUnsafe(answer, { headers: { "cache-control": "no-store" } });

const refused = <E extends RouteError>(
  work: Effect.Effect<HttpServerResponse.HttpServerResponse, E>,
) =>
  work.pipe(
    Effect.tapError(
      Match.type<RouteError>().pipe(
        Match.tag("PhotoStoreFailed", ({ reason }) => Effect.annotateLogs(logged, { reason })),
        Match.tag("NotAPhotoFolder", "WrongPhotosFolder", "UploadsApart", ({ message }) =>
          Effect.annotateLogs(logged, { reason: message }),
        ),
        Match.orElse(() => Effect.void),
      ),
    ),
    Effect.catch((error) => Effect.succeed(refusalOf(error))),
  );

const answered = (work: Effect.Effect<UploadStart | UploadProgress | UploadCancel, RouteError>) =>
  refused(Effect.map(work, responseTo));

/** What a chunk's request came to, for its answer. */
interface Seen {
  /** Which byte of the file its address starts at. */
  from: number;
  /** How many bytes of the file are safely on the disk, or null while nobody said. */
  has: number | null;
}

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const router = yield* HttpRouter.HttpRouter;
  const callers = yield* CoreCallers.Service;
  const uploads = yield* PhotoUploads.Service;
  const gate = yield* PhotoGate.Service;
  const config = yield* MediaConfig.Service;
  const decodeFile = bodyDecoder(PhotoFile, "Invalid file");

  const callerOf = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
    if (doorOf(request.headers["host"], config).kind === "guest") {
      return yield* new NotFound({ message: "Not found" });
    }

    return yield* callers.authorize(yield* bearerOf(request), "photos:edit");
  });

  yield* router.add(
    "POST",
    PHOTO_UPLOADS_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      return yield* answered(
        Effect.gen(function* () {
          const caller = yield* callerOf(request);

          return yield* uploads.start(caller.userId, yield* decodeFile(request));
        }),
      );
    }).pipe(Effect.withSpan("PhotoUploadRoutes.start")),
  );

  /** Fails once the caller's session ends. */
  const endedFor = ({ userId, sessionId }: CoreCallers.Caller) =>
    sessionId === undefined
      ? Effect.never
      : gate
          .ended({ userId, sessionId })
          .pipe(Effect.andThen(new Unauthenticated({ message: "This sign-in ended" })));

  yield* router.add(
    "PATCH",
    `${PHOTO_UPLOADS_PATH}/:uploadId`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { uploadId = "" } = yield* HttpRouter.params;
      const { headers } = request;
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      const outgoing = NodeHttpServerRequest.toServerResponse(request);
      const draft = draftOf(headers);
      const length = Number(headers["content-length"] ?? "0");
      const given = headers[UPLOAD_OFFSET_HEADER];

      const seen: Seen = { from: 0, has: null };

      // An HTTP/1.0 client, such as a proxy that speaks it to the server, takes no answer but the last.
      const resumes = draft !== null && incoming.httpVersion !== "1.0";

      const taking = Effect.gen(function* () {
        const caller = yield* callerOf(request);

        seen.from = yield* fromOf(request);

        // A client of the draft leaves the header out where it starts.
        const start = given === undefined && speaksDraft(headers) ? "0" : given;

        const offset = yield* decodeOffset(start).pipe(
          Effect.mapError(
            () => new InvalidArgs({ message: "Say in Upload-Offset where the chunk starts" }),
          ),
        );

        const accepted = Effect.sync(() => {
          liftRequestTime(incoming);

          if (resumes && given === undefined) {
            outgoing.writeInformation(
              104,
              resumableAt(draft, photoUploadPath(uploadId, seen.from)),
            );
          }
        });

        return yield* uploads.add(caller.userId, uploadId, {
          offset: seen.from + offset,
          length,
          bytes: Stream.interruptWhen(chunkOf(incoming), endedFor(caller)),
          endsFile: endsFile(headers),
          waits: draft !== null,
          accepted,
          reached: (bytes) => {
            seen.has = bytes;
          },
        });
      });

      let done = false;

      const response = yield* refused(
        taking.pipe(
          Effect.tap(({ kind }) =>
            Effect.sync(() => {
              done = kind === "done";
            }),
          ),
          Effect.map(responseTo),
          resumes
            ? flow(
                Effect.catchTags({
                  UploadTaken: () => hangUp(incoming),
                  ChunkCutOff: () => hangUp(incoming),
                }),
                hangsUpAtStop(incoming),
              )
            : (work) => work,
        ),
      );

      yield* letGoBy(incoming, outgoing, length, scope);

      if (draft === null) return response;

      const offset = seen.has === null || seen.has < seen.from ? null : seen.has - seen.from;

      return HttpServerResponse.setHeaders(response, uploadState(draft, offset, done));
    }).pipe(Effect.withSpan("PhotoUploadRoutes.add")),
  );

  // The router hands a `HEAD` to the route of its `GET`, and there is nothing to get here.
  yield* router.add(
    "GET",
    `${PHOTO_UPLOADS_PATH}/:uploadId`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { uploadId = "" } = yield* HttpRouter.params;
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);

      return yield* refused(
        Effect.gen(function* () {
          if (request.method !== "HEAD") return yield* new NotFound({ message: "Not found" });

          const caller = yield* callerOf(request);
          const from = yield* fromOf(request);

          if (saysBody(request.headers)) {
            return yield* new InvalidArgs({ message: "Ask for the offset without saying one" });
          }

          const has = yield* uploads.reached(caller.userId, uploadId);

          if (has < from) return yield* new PhotoUploads.UploadMoved({ offset: has });

          // Not done, whatever is there: the client then sends the end of the file, which has no
          // bytes when all are there, and gets the photo.
          return HttpServerResponse.empty({
            status: 204,
            headers: {
              "cache-control": "no-store",
              ...uploadState(draftOf(request.headers) ?? "6", has - from, false),
            },
          });
        }).pipe(
          // The request before it does not end. Its client asks again by itself.
          Effect.catchTag("UploadBusy", () => hangUp(incoming)),
          hangsUpAtStop(incoming),
        ),
      );
    }).pipe(Effect.withSpan("PhotoUploadRoutes.reached")),
  );

  yield* router.add(
    "DELETE",
    `${PHOTO_UPLOADS_PATH}/:uploadId`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { uploadId = "" } = yield* HttpRouter.params;

      return yield* answered(
        Effect.flatMap(callerOf(request), ({ userId }) => uploads.cancel(userId, uploadId)),
      );
    }).pipe(Effect.withSpan("PhotoUploadRoutes.cancel")),
  );
});

/** The upload routes. */
export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | CoreCallers.Service
  | PhotoUploads.Service
  | PhotoGate.Service
  | MediaConfig.Service
> = Layer.effectDiscard(make);
