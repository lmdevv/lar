/**
 * Sends a file into its person's photo vault (`@lar-media/contracts/photo-uploads`), a chunk at a
 * time, going on after a dropped connection or a restarted server from what the server has.
 */
import { CommandFailure, Conflict, Internal } from "@lar-media/contracts/errors";
import {
  PHOTO_UPLOADS_PATH,
  PhotoFile,
  UploadMoved,
  UploadProgress,
  UploadStart,
  photoUploadPath,
} from "@lar-media/contracts/photo-uploads";
import type { UploadDone } from "@lar-media/contracts/photo-uploads";
import { Clock, Duration, Effect, Option, Schema } from "effect";

import { baseUrl, commandFailureOf, decodeSuccess, encodeJson, send } from "./media-http";
import type { MediaRequest, MediaResponse } from "./media-http";
import type { MediaRouteError, Options } from "./media-routes";
import { ProtocolError } from "./sdk-errors";
import type { TransportError } from "./sdk-errors";

/** A chunk's bytes: a `File`'s slice in a browser, or bytes read from a disk. */
export type ChunkBytes = NonNullable<MediaRequest["chunk"]>["bytes"];

/** What a file came to: its photo in the vault, and whether that was there, or in the trash. */
export type Uploaded = Omit<UploadDone, "kind">;

/** How long an upload goes on failing, without the server taking a byte, before it gives up. */
const GIVE_UP_AFTER = Duration.minutes(2);

/**
 * How fast a server hashes a file at the least: an old disk that streams a film to someone and takes
 * other uploads meanwhile. A server that is busy with a file is given this time for its size on top,
 * about two minutes for each GiB.
 */
const HASHED_IN_A_SECOND = 8 * 1024 * 1024;

const FIRST_WAIT = Duration.millis(500);

const LONGEST_WAIT = Duration.seconds(10);

/** The longest wait before bytes are sent again over a line that broke with them each time. */
const LONGEST_RESEND_WAIT = Duration.minutes(1);

/** How long an upload waits at the least for a server that is busy with it. */
const BUSY_WAIT_SECONDS = 1;

/** How long the body of a refusal may take, whose status has said what matters most. */
const REFUSAL_BODY_WITHIN_MS = 3000;

/** How long giving an upload up waits for another request of it to end. */
const CANCEL_WITHIN = Duration.seconds(30);

/** How often a file is started again: its upload expired, its bytes were lost or were not the file. */
const RESTARTS_MAX = 1;

/** Answers of a server that is starting, stopping, or in trouble, which may pass. */
const PASSING: ReadonlySet<number> = new Set([408, 429, 500, 503]);

/**
 * Those that tell no more than no answer does: the line stood still, or the server, or a proxy in
 * front of it, takes nothing from anyone for now.
 */
const AWAY: ReadonlySet<number> = new Set([408, 429, 503]);

const MOVED = 409;

const BUSY = 423;

const DIFFERS = 422;

const UNKNOWN = 404;

const TOO_LARGE = 413;

const NOTHING = new Uint8Array(new ArrayBuffer(0));

const decodeMoved = Schema.decodeUnknownOption(UploadMoved);

const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

const decodeCommandFailure = Schema.decodeUnknownOption(CommandFailure);

/**
 * `fetch`, with `null` for the body of a refusal that is not JSON, breaks off, or does not end. A
 * proxy in front of the server answers with a page, and its status says enough.
 */
const fetchJudged: typeof fetch = async (input, init) => {
  const leaving = new AbortController();

  const leave = () => {
    leaving.abort();
  };

  init?.signal?.addEventListener("abort", leave);

  const response = await fetch(input, { ...init, signal: leaving.signal });

  if (response.ok) return response;

  const late = setTimeout(leave, REFUSAL_BODY_WITHIN_MS);
  const text = await response.text().catch(() => "");

  clearTimeout(late);

  return new Response(Option.isSome(readJson(text)) ? text : "null", response);
};

/** Whether the server itself refused, and not something in front of it. */
const isServers = ({ body }: MediaResponse): boolean => Option.isSome(decodeCommandFailure(body));

const nothingHere = ({ status, identity }: MediaResponse) =>
  new Internal({
    message: `Nothing takes photo uploads at this address (HTTP ${String(status)}): the server is older than they are, this is not its address, or something in front of it refuses them`,
    ...identity,
  });

const busyWait = ({ retryAfterSeconds }: MediaResponse): Duration.Duration =>
  Duration.seconds(
    Math.max(
      BUSY_WAIT_SECONDS,
      Option.getOrElse(retryAfterSeconds, () => 0),
    ),
  );

/** Where an upload is. */
interface Place {
  readonly uploadId: string;
  readonly chunkBytes: number;
  /** How many bytes the server has; null when it is to say, after an answer that did not arrive. */
  readonly offset: number | null;
}

/** What an upload waits for to pass, since when, and how long that may last altogether. */
interface Trouble {
  readonly limit: Duration.Duration;
  since: number | null;
  waits: number;
}

const troubleOf = (limit: Duration.Duration): Trouble => ({ limit, since: null, waits: 0 });

/** Twice as long as the last wait of `trouble`, `longest` at the most, and at least `asked`. */
const longer = (
  { waits }: Trouble,
  longest: Duration.Duration,
  asked: Option.Option<number>,
): Duration.Duration =>
  Duration.max(
    Duration.min(Duration.times(FIRST_WAIT, 2 ** waits), longest),
    Duration.seconds(Option.getOrElse(asked, () => 0)),
  );

const calm = (trouble: Trouble): void => {
  trouble.since = null;
  trouble.waits = 0;
};

/**
 * Waits, or until `sooner` ends. When `trouble` would then have lasted past its limit it fails with
 * `error` now. It can be interrupted, also in what cannot be otherwise.
 */
const waitIn = Effect.fnUntraced(function* <F>(
  trouble: Trouble,
  wait: Duration.Duration,
  error: F,
  sooner: Effect.Effect<void> = Effect.never,
) {
  const now = yield* Clock.currentTimeMillis;

  trouble.since ??= now;

  if (now + Duration.toMillis(wait) > trouble.since + Duration.toMillis(trouble.limit)) {
    return yield* Effect.fail(error);
  }

  trouble.waits += 1;

  return yield* Effect.interruptible(
    Effect.timeoutOrElse(sooner, { duration: wait, orElse: () => Effect.void }),
  );
});

/**
 * Sends `file`, whose bytes from `start` to before `end` are `read(start, end)`, into the vault of
 * the session's person, and answers its photo. `onSent` hears how many bytes the server has, and of
 * which upload, for `cancel`.
 *
 * A file whose `sha256` is given is not sent when the vault has it, and goes on where an earlier
 * upload of it stopped, by this client or another.
 *
 * An upload gives up after two minutes in which the server took nothing. With `whileAway` it never
 * does so while the server is out of reach or takes nothing from anyone: it waits, longer each time
 * until the server has more of the file than before. `whileAway` runs during each such wait, and the
 * upload goes on at once when it ends, as when the network is back. Interrupted, such an upload ends
 * at once but for a start that is on its way: it hears that answer first, so that `onSent` has named
 * the upload there is to `cancel`.
 */
export const upload = Effect.fn("PhotoUploads.upload")(function* <E>(
  options: Options,
  file: PhotoFile,
  read: (start: number, end: number) => Effect.Effect<ChunkBytes, E>,
  onSent: (bytes: number, uploadId: string) => Effect.Effect<void> = () => Effect.void,
  whileAway: Effect.Effect<void> | null = null,
): Effect.fn.Return<Uploaded, MediaRouteError | E> {
  const body = yield* encodeJson(PhotoFile, file);

  const startRequest = Effect.map(options.bearer, (bearer): MediaRequest => ({
    operation: "photos.upload.start",
    url: `${baseUrl(options.url)}${PHOTO_UPLOADS_PATH}`,
    method: "POST",
    body: Option.some(body),
    bearer,
  }));

  const chunkRequest = Effect.fnUntraced(function* ({ uploadId, offset, chunkBytes }: Place) {
    const end = Math.min((offset ?? file.bytes) + chunkBytes, file.bytes);

    const request: MediaRequest = {
      operation: "photos.upload.send",
      url: `${baseUrl(options.url)}${photoUploadPath(uploadId)}`,
      method: "PATCH",
      body: Option.none(),
      chunk: {
        bytes: offset === null || offset === end ? NOTHING : yield* read(offset, end),
        offset: offset ?? 0,
      },
      bearer: yield* options.bearer,
    };

    return request;
  });

  /** How many bytes the server has had since the file was last started; -1 until it says. */
  let most = -1;
  let restarts = 0;

  const failing = troubleOf(GIVE_UP_AFTER);

  const busy = troubleOf(
    Duration.sum(GIVE_UP_AFTER, Duration.seconds(file.bytes / HASHED_IN_A_SECOND)),
  );

  /** With `whileAway`: requests without bytes that did not reach the server since it was last well. */
  const away = troubleOf(Duration.infinity);

  /** With `whileAway`: bytes that did not reach the server since it last had more of the file. */
  const resending = troubleOf(Duration.infinity);

  /** Waits for a failure that may pass: longer each time, and at least as long as the server asked. */
  const waitAfter = <F>(error: F, retryAfter: Option.Option<number> = Option.none()) =>
    waitIn(failing, longer(failing, LONGEST_WAIT, retryAfter), error);

  /** Waits after a `request` that the server did not get, or took nothing of. */
  const waitAway = Effect.fnUntraced(function* <F>(
    { chunk }: MediaRequest,
    error: F,
    retryAfter: Option.Option<number> = Option.none(),
  ) {
    if (whileAway === null) return yield* waitAfter(error, retryAfter);

    const hadBytes = chunk !== undefined && chunk.bytes !== NOTHING;
    const trouble = hadBytes ? resending : away;
    const wait = longer(trouble, hadBytes ? LONGEST_RESEND_WAIT : LONGEST_WAIT, retryAfter);

    calm(failing);

    return yield* waitIn(trouble, wait, error, whileAway);
  });

  /** The answer to a request, or null after waiting for the server to be reached again. */
  const answerOf = (
    request: MediaRequest,
  ): Effect.Effect<MediaResponse | null, TransportError | ProtocolError> =>
    send(request, fetchJudged).pipe(
      Effect.tap(({ status }) =>
        Effect.sync(() => {
          if (!PASSING.has(status)) calm(away);
        }),
      ),
      Effect.catchTag("TransportError", (error) => waitAway(request, error).pipe(Effect.as(null))),
    );

  /**
   * Waits for what a refusal tells of to pass, or fails with `lasting` when it will not. One that is
   * not the server's own says nothing of this file, so it is about the address.
   */
  const refusedBy = Effect.fnUntraced(function* (
    request: MediaRequest,
    response: MediaResponse,
    lasting: MediaRouteError = isServers(response)
      ? commandFailureOf(request, response)
      : nothingHere(response),
  ) {
    if (response.status === BUSY) {
      // The server is well and at it: an earlier request has not ended, or it is hashing the file.
      calm(failing);

      return yield* waitIn(
        busy,
        busyWait(response),
        new Conflict({
          message:
            "The server is still busy with an earlier try at this file; upload it again later to see what became of it",
          ...response.identity,
        }),
      );
    }

    if (!PASSING.has(response.status)) return yield* lasting;

    const failure = commandFailureOf(request, response);

    return yield* AWAY.has(response.status)
      ? waitAway(request, failure, response.retryAfterSeconds)
      : waitAfter(failure, response.retryAfterSeconds);
  });

  /**
   * Goes on from the `offset` the server says it has. Only more bytes than it ever had end the
   * trouble before them: an answer alone does not.
   */
  const reached = Effect.fnUntraced(function* (from: Omit<Place, "offset">, offset: number) {
    if (offset > most) {
      most = offset;
      calm(failing);
      calm(busy);
      calm(resending);
      yield* onSent(offset, from.uploadId);
    }

    return { ...from, offset };
  });

  /** Goes on from what the server has after a chunk, or fails with `error` when it took nothing. */
  const reachedAfter = Effect.fnUntraced(function* (
    place: Place,
    offset: number,
    error: MediaRouteError,
  ) {
    if (offset < most) {
      // The server lost what it had, which is as good as starting the file again.
      if (restarts === RESTARTS_MAX) return yield* error;

      restarts += 1;
      most = -1;
    } else if (offset === most) {
      yield* waitAfter(error);
    }

    return yield* reached(place, offset);
  });

  /** Starts the upload, and answers where it is, or the photo the vault has. */
  const startBy = Effect.fnUntraced(function* (
    request: MediaRequest,
  ): Effect.fn.Return<Place | Uploaded | null, MediaRouteError> {
    const response = yield* answerOf(request);

    if (response === null) return null;

    if (response.ok) {
      const started = yield* decodeSuccess(request, UploadStart, response);

      return started.kind === "have"
        ? { photoId: started.photoId, had: true, restored: started.restored }
        : yield* reached(started, started.offset);
    }

    yield* refusedBy(
      request,
      response,
      response.status === UNKNOWN ? nothingHere(response) : undefined,
    );

    return null;
  });

  const start = Effect.flatMap(startRequest, (request) =>
    whileAway === null ? startBy(request) : Effect.uninterruptible(startBy(request)),
  );

  /** Sends the next chunk, and answers where the upload is then; null for one to start again. */
  const sendFrom = Effect.fnUntraced(function* (
    place: Place,
  ): Effect.fn.Return<Place | Uploaded | null, MediaRouteError | E> {
    const request = yield* chunkRequest(place);
    const response = yield* answerOf(request);
    const unsure: Place = { ...place, offset: null };

    if (response === null) return unsure;

    if (response.ok) {
      const progress = yield* decodeSuccess(request, UploadProgress, response);

      if (progress.kind === "more") {
        // An answer to how far the upload is may well be what the server had before.
        return place.offset === null && progress.offset === most
          ? { ...place, offset: most }
          : yield* reachedAfter(
              place,
              progress.offset,
              new ProtocolError({
                operation: request.operation,
                message: "The server took none of the bytes it was sent",
                cause: progress,
                ...response.identity,
              }),
            );
      }

      yield* reached(place, file.bytes);

      return { photoId: progress.photoId, had: progress.had, restored: progress.restored };
    }

    const { status } = response;
    const moved = status === MOVED ? decodeMoved(response.body) : Option.none();

    if (Option.isSome(moved)) {
      return yield* reachedAfter(place, moved.value.offset, commandFailureOf(request, response));
    }

    const fromStart = status === UNKNOWN || status === DIFFERS;

    if (fromStart && isServers(response) && restarts < RESTARTS_MAX) {
      restarts += 1;
      most = -1;

      return null;
    }

    yield* refusedBy(
      request,
      response,
      status === TOO_LARGE
        ? new Internal({
            message: `Something in front of the server, such as a reverse proxy, refuses pieces of this size; let it take request bodies of ${String(Math.ceil(place.chunkBytes / 1024 ** 2))} MiB`,
            ...response.identity,
          })
        : undefined,
    );

    return unsure;
  });

  let at: Place | null = null;

  for (;;) {
    const next: Place | Uploaded | null = yield* at === null ? start : sendFrom(at);

    if (next !== null && "photoId" in next) return next;

    at = next;
  }
});

/**
 * Gives an unfinished upload up, which frees its room on the server at once. One that is not there,
 * as after an answer that was lost, is given up already, and one that is done stays a photo.
 */
export const cancel = Effect.fn("PhotoUploads.cancel")(function* (
  options: Options,
  uploadId: string,
): Effect.fn.Return<void, MediaRouteError> {
  const busy = troubleOf(CANCEL_WITHIN);

  for (;;) {
    const request: MediaRequest = {
      operation: "photos.upload.cancel",
      url: `${baseUrl(options.url)}${photoUploadPath(uploadId)}`,
      method: "DELETE",
      body: Option.none(),
      bearer: yield* options.bearer,
    };

    const response = yield* send(request, fetchJudged);

    if (response.ok || (response.status === UNKNOWN && isServers(response))) return undefined;

    const failure = commandFailureOf(request, response);

    if (response.status !== BUSY) return yield* failure;

    yield* waitIn(busy, busyWait(response), failure);
  }
});
