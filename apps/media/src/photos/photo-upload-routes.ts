/**
 * The routes a client uploads photos through (`@lar-media/contracts/photo-uploads`), for a session
 * with `photos:edit` at the household's address. The guest address has none of them.
 */
import { InvalidArgs, NotFound } from "@lar-media/contracts/errors";
import {
  PHOTO_UPLOADS_PATH,
  PhotoFile,
  UPLOAD_OFFSET_HEADER,
  type UploadCancel,
  type UploadProgress,
  type UploadStart,
} from "@lar-media/contracts/photo-uploads";
import { Bytes } from "@lar-media/contracts/units";
import type { CallError } from "@lar-media/sdk/effect";
import { Duration, Effect, Layer, Match, Schema, Stream } from "effect";
import {
  type HttpServerError,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { bearerOf, bodyDecoder, failureResponse } from "../http/command-routes.ts";
import { doorOf } from "../http/doors.ts";
import { retryAfter } from "../http/rate-limit.ts";
import * as MediaConfig from "../media-config.ts";
import * as PhotoUploads from "./photo-uploads.ts";

/** How long a chunk may stand still before the server keeps what came and closes it. */
const CHUNK_IDLE = Duration.seconds(30);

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
  Schema.FiniteFromString.pipe(Schema.decodeTo(Bytes)),
);

/**
 * Reads what is left of a refused chunk, since a proxy or a client that is still sending when the
 * connection closes may never see the answer. The body's limit bounds it.
 */
const drained = (request: HttpServerRequest.HttpServerRequest) =>
  request.stream.pipe(Stream.timeout(CHUNK_IDLE), Stream.runDrain, Effect.ignore);

const logged = Effect.logWarning("PhotoUploadRoutes.store_failed");

const answered = (work: Effect.Effect<UploadStart | UploadProgress | UploadCancel, RouteError>) =>
  work.pipe(
    Effect.map((answer) =>
      HttpServerResponse.jsonUnsafe(answer, { headers: { "cache-control": "no-store" } }),
    ),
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

const make = Effect.gen(function* () {
  const router = yield* HttpRouter.HttpRouter;
  const callers = yield* CoreCallers.Service;
  const uploads = yield* PhotoUploads.Service;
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

  yield* router.add(
    "PATCH",
    `${PHOTO_UPLOADS_PATH}/:uploadId`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const { uploadId = "" } = yield* HttpRouter.params;
      const body = { read: false };

      const bytes = Stream.suspend(() => {
        body.read = true;

        return request.stream.pipe(
          Stream.mapError((_error: HttpServerError.HttpServerError) => new ChunkCutOff()),
          Stream.timeoutOrElse({
            duration: CHUNK_IDLE,
            orElse: () => Stream.fail(new ChunkCutOff()),
          }),
        );
      });

      const response = yield* answered(
        Effect.gen(function* () {
          const caller = yield* callerOf(request);

          const offset = yield* decodeOffset(request.headers[UPLOAD_OFFSET_HEADER]).pipe(
            Effect.mapError(
              () => new InvalidArgs({ message: "Say in Upload-Offset where the chunk starts" }),
            ),
          );

          const length = Number(request.headers["content-length"] ?? "0");

          return yield* uploads.add(caller.userId, uploadId, { offset, length, bytes });
        }),
      );

      if (!body.read) yield* drained(request);

      return response;
    }).pipe(Effect.withSpan("PhotoUploadRoutes.add")),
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
  HttpRouter.HttpRouter | CoreCallers.Service | PhotoUploads.Service | MediaConfig.Service
> = Layer.effectDiscard(make);
