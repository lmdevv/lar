/**
 * Music's byte responses on Effect's HTTP server: a file with byte ranges and validators, a
 * transcode streamed as ffmpeg writes it, the finished transcode a client polls for, and a fresh
 * encode from an offset. Each stops mid-body once the session that admitted its ticket ends
 * (ADR 0011).
 */
import { MusicStreamTimingHeader } from "@lar-media/contracts/music-playback";
import { Duration, Effect, FileSystem, Option, Schema, type Scope, Stream } from "effect";
import { HttpEffect, type HttpServerRequest, HttpServerResponse } from "effect/http";

import { ByteRange, parseByteRange } from "../http/byte-range.ts";
import { isNotFound } from "../platform/file-info.ts";
import { isFragmentedProfile, type TranscodeProfile } from "./ffmpeg-args.ts";
import * as Files from "./music-files.ts";
import { estimatedTimingHeaders, timingHeaders } from "./sample-timing.ts";
import * as MusicTranscoder from "./transcoder.ts";
import { Opened, Prepared } from "./transcoder.ts";
import type { Transcoded, TranscodeInput } from "./transcoder.ts";

/** `Cache-Control` for audio streams: private to the listener, reusable for an hour. */
const STREAM_CACHE_CONTROL = "private, max-age=3600";

const READ_CHUNK = 256 * 1024;

/** A `503` that tells a client polling for a finished file to ask again after `retryAfter`. */
const pending = (retryAfter: Duration.Duration) =>
  HttpServerResponse.text("Preparing the file; retry shortly", {
    status: 503,
    headers: {
      "cache-control": "no-store",
      "retry-after": String(Math.ceil(Duration.toSeconds(retryAfter))),
    },
  });

/** How soon a client asks again for a finished file that went from the cache as it was served. */
const PREPARE_AGAIN = Duration.seconds(2);

/** A byte response stopped because the session that admitted it ended. */
class SessionEndedMidResponse extends Schema.TaggedError<
  SessionEndedMidResponse,
  { readonly brand: unique symbol }
>()("SessionEndedMidResponse", {}) {}

/**
 * `body`, failing once `sessionEnded` completes, which aborts the response (ADR 0011). Without a
 * session to follow, `body` as it is.
 */
const untilSessionEnds = <E>(
  body: Stream.Stream<Uint8Array, E>,
  sessionEnded: Effect.Effect<void> | undefined,
): Stream.Stream<Uint8Array, E | SessionEndedMidResponse> =>
  sessionEnded === undefined
    ? body
    : body.pipe(
        Stream.interruptWhen(sessionEnded.pipe(Effect.andThen(new SessionEndedMidResponse()))),
      );

/** How a file response describes its body. */
interface FileResponseOptions {
  readonly contentType: string;
  readonly openBeforeServing?: boolean;
  /** Extra headers sent with every status, such as stream timing. */
  readonly headers?: ReadonlyArray<readonly [string, string]>;
  readonly sessionEnded: Effect.Effect<void> | undefined;
}

/**
 * The version of a file's bytes, its size and change time in base 36 in quotes, as the core's
 * track download revision names it, so a device resumes with `If-Range`.
 */
const etagOf = (size: number, mtimeMs: number): string =>
  `"${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}"`;

/** Headers as Node sends them, by lowercase name. */
const lowercased = (
  headers: ReadonlyArray<readonly [string, string]>,
): Readonly<Record<string, string>> =>
  Object.fromEntries(headers.map(([name, value]) => [name.toLowerCase(), value]));

const matchesEtag = (header: string, etag: string): boolean =>
  header.trim() === "*" ||
  header.split(",").some((candidate) => candidate.trim().replace(/^W\//u, "") === etag);

/** A file to answer with: its size, its change time, and its bytes from an offset. */
interface FileSource {
  readonly size: number;
  readonly mtimeMs: number;
  readonly bytes: (offset: number, length: number) => Stream.Stream<Uint8Array, unknown>;
}

/**
 * Answers `request` with `source`: `304` for a matching `If-None-Match`, `206` for a byte range
 * (honoured only when `If-Range` matches), `416` past the end, and the whole file otherwise, with
 * `ETag`, `Last-Modified`, and `Accept-Ranges`.
 */
const sourceResponse = (
  request: HttpServerRequest.HttpServerRequest,
  source: FileSource,
  options: FileResponseOptions,
): HttpServerResponse.HttpServerResponse => {
  const { size, mtimeMs } = source;
  const etag = etagOf(size, mtimeMs);
  const lastModified = new Date(Math.trunc(mtimeMs)).toUTCString();

  const headers = {
    "accept-ranges": "bytes",
    "cache-control": STREAM_CACHE_CONTROL,
    "content-type": options.contentType,
    etag,
    "last-modified": lastModified,
    ...lowercased(options.headers ?? []),
  };

  const ifNoneMatch = request.headers["if-none-match"];

  if (ifNoneMatch !== undefined && matchesEtag(ifNoneMatch, etag)) {
    return HttpServerResponse.empty({ status: 304, headers });
  }

  const ifRange = request.headers["if-range"];
  const rangeAllowed = ifRange === undefined || ifRange === etag || ifRange === lastModified;
  const range = parseByteRange(rangeAllowed ? request.headers["range"] : undefined, size);

  const body = (status: number, offset: number, bytes: number, more: Record<string, string>) =>
    HttpServerResponse.stream(
      untilSessionEnds(
        bytes === 0 ? Stream.empty : source.bytes(offset, bytes),
        options.sessionEnded,
      ),
      {
        status,
        headers: { ...headers, ...more, "content-length": String(bytes) },
        contentType: options.contentType,
        contentLength: bytes,
      },
    );

  return ByteRange.$match(range, {
    Full: () => body(200, 0, size, {}),
    Partial: ({ start, end }) =>
      body(206, start, end - start + 1, { "content-range": `bytes ${start}-${end}/${size}` }),
    Unsatisfiable: () =>
      HttpServerResponse.empty({
        status: 416,
        headers: { ...headers, "content-range": `bytes */${size}` },
      }),
  });
};

/**
 * Answers `request` with the file at `path` (`sourceResponse`). Fails with `FileError` when the
 * file cannot be read; a missing one has `missing: true`.
 */
export const fileResponse = Effect.fn("MusicResponses.file")(function* (
  request: HttpServerRequest.HttpServerRequest,
  path: string,
  options: FileResponseOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* Files.statPath(path);

  if (info.kind !== "file") {
    return yield* new Files.FileError({ operation: "serve", path, missing: true, cause: null });
  }

  // Reject an unreadable song before advertising a range the player would wait for.
  if (options.openBeforeServing === true) {
    return yield* fs.open(path).pipe(
      Effect.flatMap((file) => openFileResponse(request, file, options)),
      Effect.mapError(
        (cause) =>
          new Files.FileError({ operation: "open", path, missing: isNotFound(cause), cause }),
      ),
    );
  }

  return sourceResponse(
    request,
    {
      size: info.size,
      mtimeMs: info.mtimeMs,
      bytes: (offset, length) =>
        fs.stream(path, { offset, bytesToRead: length, chunkSize: READ_CHUNK }),
    },
    options,
  );
});

/**
 * Answers `request` with a file the caller opened (`sourceResponse`), read from the open handle, so
 * the bytes are the file's even when its path is removed before the body ends.
 */
export const openFileResponse = Effect.fn("MusicResponses.open_file")(function* (
  request: HttpServerRequest.HttpServerRequest,
  file: FileSystem.File,
  options: FileResponseOptions,
) {
  const info = yield* file.stat;

  const bytes = (offset: number, length: number) =>
    Stream.paginate({ offset, left: length }, ({ offset: at, left }) =>
      file.readAlloc(Math.min(READ_CHUNK, left), { position: BigInt(at) }).pipe(
        Effect.map((read) => {
          const chunk = Option.getOrElse(read, () => new Uint8Array(0));
          const rest = left - chunk.length;

          return [
            chunk.length === 0 ? [] : [chunk],
            chunk.length === 0 || rest === 0
              ? Option.none()
              : Option.some({ offset: at + chunk.length, left: rest }),
          ] as const;
        }),
      ),
    );

  return sourceResponse(
    request,
    {
      size: Number(info.size),
      mtimeMs: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
      bytes,
    },
    options,
  );
});

const OPENING_RANGE = /^bytes=0-1?$/u;

/** A plain `GET` of the whole stream, which a live transcode can answer. */
const wantsWholeStream = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const range = request.headers["range"];

  return (
    request.method === "GET" &&
    (range === undefined || OPENING_RANGE.test(range.trim())) &&
    request.headers["if-range"] === undefined &&
    request.headers["if-none-match"] === undefined
  );
};

/** Whether a file response failed because its file is not there. */
const isGone = (error: unknown): error is Files.FileError =>
  error instanceof Files.FileError && error.missing;

const finishedFile = (
  request: HttpServerRequest.HttpServerRequest,
  profile: TranscodeProfile,
  { path, timing }: Transcoded,
  sessionEnded: Effect.Effect<void> | undefined,
) =>
  fileResponse(request, path, {
    contentType: profile === "opus-96" ? "audio/webm" : "audio/mp4",
    headers: Option.match(timing, { onNone: () => [], onSome: timingHeaders }),
    sessionEnded,
  });

/**
 * Logs a transcode that failed after its response's first byte. The response's body runs after
 * the request's handler returns, outside what the handler annotates its logs with, so the route
 * builds this with the fields its own lines carry.
 */
export type LiveFailed = (error: MusicTranscoder.TranscodeError) => Effect.Effect<void>;

const liveContentType = (profile: TranscodeProfile): string => {
  if (profile === "opus-96") return "audio/webm";

  return isFragmentedProfile(profile) ? "audio/mp4" : "audio/aac";
};

const liveResponse = (
  input: TranscodeInput,
  bytes: Stream.Stream<Uint8Array, MusicTranscoder.TranscodeError>,
  timing: ReadonlyArray<readonly [string, string]>,
  sessionEnded: Effect.Effect<void> | undefined,
  liveFailed: LiveFailed,
) =>
  HttpEffect.scopeTransferToStream(
    HttpServerResponse.stream(
      untilSessionEnds(bytes.pipe(Stream.tapError(liveFailed)), sessionEnded),
      {
        headers: {
          "cache-control": "no-store",
          ...lowercased(timing),
        },
        contentType: liveContentType(input.profile),
      },
    ),
  );

/**
 * Answers `request` with the transcode of `input`. A `GET` for the whole stream while it is still
 * being transcoded gets a `200` streamed as ffmpeg writes it, with no `Content-Length`, no `ETag`,
 * and `Cache-Control: no-store`: fragmented profiles as `audio/mp4` with estimated timing headers
 * (`MusicStreamTimingHeader.estimated`), AAC profiles as ADTS (`audio/aac`), and `opus-96` as
 * `audio/webm`. A failure after the first byte aborts the response and is logged with `liveFailed`.
 * Other requests wait for the finished file, and so does every request for Opus packets being
 * copied (`copiesSource`). The live stream holds the transcode in the request's scope until its
 * body ends, and keeps the transcode's files in the cache.
 *
 * @returns The response, or `TranscodeError` when the transcode fails before its first byte, or
 *   `FileError` when the finished file cannot be read.
 */
export const transcodedResponse = Effect.fn("MusicResponses.transcoded")(function* (
  request: HttpServerRequest.HttpServerRequest,
  input: TranscodeInput,
  sessionEnded: Effect.Effect<void> | undefined,
  liveFailed: LiveFailed,
): Effect.fn.Return<
  HttpServerResponse.HttpServerResponse,
  MusicTranscoder.TranscodeError | Files.FileError,
  MusicTranscoder.Service | FileSystem.FileSystem | Scope.Scope
> {
  const transcoder = yield* MusicTranscoder.Service;

  // The pruner spares a file the transcoder answered until the request ends, so it is gone only if
  // something else deleted it: transcode it again once rather than answer that it is gone.
  const servedFinished = (transcoded: Transcoded) =>
    finishedFile(request, input.profile, transcoded, sessionEnded).pipe(
      Effect.catchIf(isGone, () =>
        transcoder
          .transcode(input)
          .pipe(
            Effect.flatMap((again) => finishedFile(request, input.profile, again, sessionEnded)),
          ),
      ),
    );

  if (MusicTranscoder.copiesSource(input) || !wantsWholeStream(request)) {
    return yield* servedFinished(yield* transcoder.transcode(input));
  }

  const opened = yield* transcoder.open(input);

  return yield* Opened.$match(opened, {
    Finished: ({ transcoded }) => servedFinished(transcoded),
    Live: ({ timing, bytes }) =>
      Effect.succeed(
        liveResponse(
          input,
          bytes,
          Option.match(timing, { onNone: () => [], onSome: estimatedTimingHeaders }),
          sessionEnded,
          liveFailed,
        ),
      ),
  });
});

/**
 * Answers a request for the finished transcode of `input` (`&finished=1`, `GET` or `HEAD`, and any
 * `HEAD` of a transcoded stream): the cached file with `Content-Length`, `ETag`, byte ranges, and
 * the measured timing. While the transcode is prepared in the background, or joined while another
 * request streams it, it answers `503` with `Retry-After` and `Cache-Control: no-store` instead, so
 * a client polls rather than holding a connection through the encode, and leaving does not stop it.
 *
 * @returns The response, or `TranscodeError` when the background transcode failed just now, or
 *   `FileError` when the finished file cannot be read.
 */
export const finishedResponse = Effect.fn("MusicResponses.finished")(function* (
  request: HttpServerRequest.HttpServerRequest,
  input: TranscodeInput,
  sessionEnded: Effect.Effect<void> | undefined,
) {
  const transcoder = yield* MusicTranscoder.Service;
  const prepared = yield* transcoder.prepare(input);

  return yield* Prepared.$match(prepared, {
    // A finished file deleted outside the pruner is prepared again, and the client polls.
    Ready: ({ transcoded }) =>
      finishedFile(request, input.profile, transcoded, sessionEnded).pipe(
        Effect.catchIf(isGone, () =>
          transcoder
            .prepare(input)
            .pipe(
              Effect.map((again) =>
                Prepared.$is("Pending")(again) ? pending(again.retryAfter) : pending(PREPARE_AGAIN),
              ),
            ),
        ),
      ),
    Pending: ({ retryAfter }) => Effect.succeed(pending(retryAfter)),
    Failed: ({ error }) => Effect.fail(error),
  });
});

/**
 * Answers a request for the transcode of `input` from `startMs` into the song (`&start=` on a
 * transcoded profile) with a fresh encode from that point, whatever the cache holds: a `200`
 * streamed like a live transcode, with `X-Music-Start-Samples`, `X-Music-Priming-Samples`, and
 * `X-Music-Sample-Rate`, plus an estimated `X-Music-Duration-Samples` for the fragmented profiles.
 * Ranges and validators do not apply. An offset past the song's end answers `Content-Length: 0`,
 * since Firefox asks again and again for an empty stream without a length. ffmpeg stops when the client goes away; a failure after the
 * first byte is logged with `liveFailed`.
 *
 * @returns The response, or `TranscodeError` when ffmpeg fails before its first byte, or
 *   `OffsetRunsBusy` when every offset run is taken.
 */
export const offsetResponse = Effect.fn("MusicResponses.offset")(function* (
  input: TranscodeInput,
  startMs: number,
  sessionEnded: Effect.Effect<void> | undefined,
  liveFailed: LiveFailed,
) {
  const transcoder = yield* MusicTranscoder.Service;
  const opened = yield* transcoder.openAt(input, startMs);

  return liveResponse(
    input,
    opened.bytes,
    [
      [MusicStreamTimingHeader.start, String(opened.startSamples)],
      [MusicStreamTimingHeader.priming, String(opened.primingSamples)],
      [MusicStreamTimingHeader.sampleRate, String(opened.sampleRate)],
      ...Option.match(opened.durationSamples, {
        onNone: () => [],
        onSome: (samples) => [
          [MusicStreamTimingHeader.duration, String(samples)] as const,
          [MusicStreamTimingHeader.estimated, "1"] as const,
        ],
      }),
      ...(opened.empty ? [["content-length", "0"] as const] : []),
    ],
    sessionEnded,
    liveFailed,
  );
});
