import { Buffer } from "node:buffer";

import {
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
  Semaphore,
} from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import { RELEASE } from "../release.ts";
import type { TranscriptWord } from "./word-aligner.ts";

/** Word-level forced alignment is disabled because `ALIGNMENT_URL` is unset. */
class AlignmentDisabled extends Schema.TaggedError<
  AlignmentDisabled,
  { readonly brand: unique symbol }
>()("AlignmentDisabled", {}) {
  override get message(): string {
    return "Word-level alignment is disabled (ALIGNMENT_URL is not configured).";
  }
}

/** ffmpeg could not extract bounded 16 kHz mono audio for alignment. */
class AlignmentAudioFailed extends Schema.TaggedError<
  AlignmentAudioFailed,
  { readonly brand: unique symbol }
>()("AlignmentAudioFailed", {
  reason: Schema.Literals(["ffmpeg_failed", "empty_audio", "too_large", "io_failed"]),
}) {
  override get message(): string {
    return `Alignment audio extraction failed (${this.reason}).`;
  }
}

/** The alignment HTTP endpoint did not return a successful response. */
class AlignmentUnavailable extends Schema.TaggedError<
  AlignmentUnavailable,
  { readonly brand: unique symbol }
>()("AlignmentUnavailable", {
  reason: Schema.Literals(["network", "timeout", "rate_limited", "server_error", "rejected"]),
  status: Schema.NullOr(Schema.Int),
  retryAfterMs: Schema.NullOr(Schema.Int),
}) {
  override get message(): string {
    return `Alignment server unavailable: ${this.reason}${this.status === null ? "" : ` (HTTP ${String(this.status)})`}`;
  }
}

/** The alignment endpoint returned an oversized or unreadable payload. */
class AlignmentMalformed extends Schema.TaggedError<
  AlignmentMalformed,
  { readonly brand: unique symbol }
>()("AlignmentMalformed", {
  reason: Schema.Literals(["too_large", "invalid_schema"]),
}) {
  override get message(): string {
    return `Alignment server returned an invalid response (${this.reason}).`;
  }
}

/** Expected failures from `AlignmentProvider.transcribeWords`. */
type AlignmentError =
  | AlignmentDisabled
  | AlignmentAudioFailed
  | AlignmentUnavailable
  | AlignmentMalformed;

/** Options for extracting audio and requesting word timestamps. */
export interface TranscribeOptions {
  /** Absolute, already-approved local path to the audio or video file. */
  readonly audioPath: string;
  /** Optional container stream index (from ffprobe `stream.index`) for multi-track video files. */
  readonly audioStreamIndex?: number | undefined;
  /** Optional BCP-47 language hint (primary subtag is forwarded to the endpoint). */
  readonly language?: string | undefined;
  /** Known media duration in seconds; selects Ogg Opus for long files and WAV for short files. */
  readonly durationSeconds?: number | undefined;
  /** Per-request HTTP timeout override. */
  readonly timeout?: Duration.Duration | undefined;
}

/** Decoded word-level timestamps returned by the alignment endpoint. */
interface TranscriptionResult {
  readonly language: string | null;
  readonly words: ReadonlyArray<TranscriptWord>;
}

/** Pluggable word-level transcription/alignment provider. */
export interface Interface {
  /** Whether `ALIGNMENT_URL` is configured on this server. */
  readonly enabled: boolean;
  /** Extracts bounded 16 kHz mono audio and fetches word-level timestamps. */
  readonly transcribeWords: (
    options: TranscribeOptions,
  ) => Effect.Effect<TranscriptionResult, AlignmentError>;
}

/** The pluggable alignment provider service. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/AlignmentProvider",
) {}

const DEFAULT_MODEL = "whisper-1";

const MAX_AUDIO_BYTES = 24 * 1024 * 1024;

const MAX_FFMPEG_ALLOC = 128 * 1024 * 1024;

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const WAV_DURATION_THRESHOLD_SECONDS = 600;

const DEFAULT_HTTP_TIMEOUT = Duration.minutes(3);

const MAX_CONCURRENT_ALIGNMENTS = 2;

const RawWord = Schema.Struct({
  word: Schema.String,
  start: Schema.optionalKey(Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))),
  end: Schema.optionalKey(Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))),
});

const VerboseJsonResponse = Schema.fromJsonString(
  Schema.Struct({
    language: Schema.optionalKey(Schema.NullOr(Schema.String)),
    words: Schema.optionalKey(Schema.NullOr(Schema.Array(RawWord))),
    segments: Schema.optionalKey(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            words: Schema.optionalKey(Schema.NullOr(Schema.Array(RawWord))),
          }),
        ),
      ),
    ),
  }),
);

const transcriptionEndpoint = (baseUrl: string): string => {
  const trimmed = baseUrl.replace(/\/+$/u, "");

  return trimmed.endsWith("/v1")
    ? `${trimmed}/audio/transcriptions`
    : `${trimmed}/v1/audio/transcriptions`;
};

const decodeVerboseJson = Schema.decodeEffect(VerboseJsonResponse);

const parseRetryAfterMs = (header: string | null, nowMs: number): number | null => {
  if (header === null) return null;
  const trimmed = header.trim();

  if (/^\d+$/u.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);

  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
};

const readBoundedText = async (
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string | null> => {
  if (body === null) return "";
  const reader = body.getReader();
  const chunks: Array<Uint8Array> = [];

  const read = async (size: number): Promise<boolean> => {
    const chunk = await reader.read();

    if (chunk.done) return true;
    const nextSize = size + chunk.value.byteLength;

    if (nextSize > limit) {
      await reader.cancel();

      return false;
    }

    chunks.push(chunk.value);

    return read(nextSize);
  };

  return (await read(0))
    ? new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
    : null;
};

type FetchOutcome = Data.TaggedEnum<{
  Ok: { readonly text: string };
  TooLarge: {};
  HttpError: { readonly status: number; readonly retryAfter: string | null };
}>;

const FetchOutcome = Data.taggedEnum<FetchOutcome>();

const languageHint = (language: string | undefined): string | null => {
  if (language === undefined) return null;
  const primary = language.trim().toLowerCase().split(/[-_]/u)[0] ?? "";

  return /^[a-z]{2,3}$/u.test(primary) ? primary : null;
};

/** Tuning options for `make`, exposed for testing custom limits or timeouts. */
export interface ProviderOptions {
  readonly baseUrl: Option.Option<string>;
  readonly apiKey: Option.Option<Redacted.Redacted>;
  readonly model: Option.Option<string>;
  readonly maxAudioBytes?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly requestTimeout?: Duration.Duration | undefined;
}

/** Builds an `AlignmentProvider` over `MediaTools` (ffmpeg) and `fetch`. */
export const make = (options: ProviderOptions) =>
  Effect.gen(function* () {
    const tools = yield* MediaTools.Service;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* MediaConfig.Service;
    const permits = yield* Semaphore.make(MAX_CONCURRENT_ALIGNMENTS);

    const maxAudioBytes = options.maxAudioBytes ?? MAX_AUDIO_BYTES;
    const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    const defaultTimeout = options.requestTimeout ?? DEFAULT_HTTP_TIMEOUT;
    const model = Option.getOrElse(options.model, () => DEFAULT_MODEL);
    const enabled = Option.isSome(options.baseUrl);

    const extractAudio = Effect.fn("AlignmentProvider.extractAudio")(function* (
      request: TranscribeOptions,
    ) {
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "lar-align-" })
        .pipe(Effect.mapError(() => new AlignmentAudioFailed({ reason: "io_failed" })));

      const useWav =
        request.durationSeconds !== undefined &&
        Number.isFinite(request.durationSeconds) &&
        request.durationSeconds > 0 &&
        request.durationSeconds <= WAV_DURATION_THRESHOLD_SECONDS;

      const useOpus = !useWav;

      const fileName = useOpus ? "audio.ogg" : "audio.wav";
      const mimeType = useOpus ? "audio/ogg" : "audio/wav";
      const outputPath = path.join(tempDir, fileName);

      const mapArgs =
        request.audioStreamIndex !== undefined
          ? ["-map", `0:${String(request.audioStreamIndex)}`]
          : ["-map", "0:a:0"];

      const codecArgs = useOpus
        ? ["-c:a", "libopus", "-b:a", "24k", "-f", "ogg"]
        : ["-c:a", "pcm_s16le", "-f", "wav"];

      const args = [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-max_alloc",
        String(MAX_FFMPEG_ALLOC),
        "-protocol_whitelist",
        "file",
        "-i",
        request.audioPath,
        ...mapArgs,
        "-vn",
        "-sn",
        "-dn",
        "-ac",
        "1",
        "-ar",
        "16000",
        ...codecArgs,
        "-fs",
        String(maxAudioBytes),
        "-y",
        outputPath,
      ];

      yield* tools
        .ffmpeg(args, { timeout: config.fileScanTimeout })
        .pipe(Effect.mapError(() => new AlignmentAudioFailed({ reason: "ffmpeg_failed" })));

      const bytes = yield* fs
        .readFile(outputPath)
        .pipe(Effect.mapError(() => new AlignmentAudioFailed({ reason: "io_failed" })));

      if (bytes.byteLength === 0) {
        return yield* new AlignmentAudioFailed({ reason: "empty_audio" });
      }

      if (bytes.byteLength > maxAudioBytes) {
        return yield* new AlignmentAudioFailed({ reason: "too_large" });
      }

      return { bytes, fileName, mimeType };
    });

    const transcribeWords = Effect.fn("AlignmentProvider.transcribeWords")(function* (
      request: TranscribeOptions,
    ) {
      if (Option.isNone(options.baseUrl)) {
        return yield* new AlignmentDisabled();
      }

      const endpoint = transcriptionEndpoint(options.baseUrl.value);
      const timeout = request.timeout ?? defaultTimeout;
      const timeoutMs = Math.max(100, Math.round(Duration.toMillis(timeout)));

      return yield* permits.withPermits(1)(
        Effect.gen(function* () {
          const audio = yield* extractAudio(request);
          const lang = languageHint(request.language);

          const outcome = yield* Effect.tryPromise({
            try: async (signal): Promise<FetchOutcome> => {
              const form = new FormData();
              const copy = new Uint8Array(audio.bytes.byteLength);
              copy.set(audio.bytes);
              form.append("file", new Blob([copy], { type: audio.mimeType }), audio.fileName);
              form.append("model", model);
              form.append("response_format", "verbose_json");
              form.append("timestamp_granularities[]", "word");

              if (lang !== null) form.append("language", lang);

              const headers = new Headers({
                "User-Agent": `Lar v${RELEASE}`,
                Accept: "application/json",
              });

              if (Option.isSome(options.apiKey)) {
                headers.set("Authorization", `Bearer ${Redacted.value(options.apiKey.value)}`);
              }

              const response = await fetch(endpoint, {
                method: "POST",
                headers,
                body: form,
                redirect: "error",
                signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
              });

              if (response.status !== 200) {
                await response.body?.cancel();

                return FetchOutcome.HttpError({
                  status: response.status,
                  retryAfter: response.headers.get("retry-after"),
                });
              }

              const text = await readBoundedText(response.body, maxResponseBytes);

              return text === null ? FetchOutcome.TooLarge() : FetchOutcome.Ok({ text });
            },
            catch: (cause) => {
              const isTimeout = cause instanceof Error && cause.name === "TimeoutError";

              return new AlignmentUnavailable({
                reason: isTimeout ? "timeout" : "network",
                status: null,
                retryAfterMs: null,
              });
            },
          }).pipe(
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.fail(
                  new AlignmentUnavailable({
                    reason: "timeout",
                    status: null,
                    retryAfterMs: null,
                  }),
                ),
            }),
          );

          const bodyText = yield* FetchOutcome.$match(outcome, {
            Ok: ({ text }) => Effect.succeed(text),
            TooLarge: () => Effect.fail(new AlignmentMalformed({ reason: "too_large" })),
            HttpError: ({ status, retryAfter }) =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  Effect.fail(
                    new AlignmentUnavailable({
                      reason:
                        status === 429
                          ? "rate_limited"
                          : status >= 500
                            ? "server_error"
                            : "rejected",
                      status,
                      retryAfterMs: parseRetryAfterMs(retryAfter, now),
                    }),
                  ),
                ),
              ),
          });

          const parsed = yield* decodeVerboseJson(bodyText).pipe(
            Effect.mapError(() => new AlignmentMalformed({ reason: "invalid_schema" })),
          );

          const topWords = parsed.words ?? null;

          const rawWords =
            topWords !== null && topWords.length > 0
              ? topWords
              : (parsed.segments ?? []).flatMap((segment) => segment.words ?? []);

          const words: ReadonlyArray<TranscriptWord> = rawWords.flatMap((item) => {
            const text = item.word.trim();

            if (
              text === "" ||
              item.start === undefined ||
              item.start === null ||
              item.end === undefined ||
              item.end === null
            ) {
              return [];
            }

            const startMs = Math.round(item.start * 1000);
            const endMs = Math.max(startMs, Math.round(item.end * 1000));

            return [{ text, startMs, endMs }];
          });

          return {
            language: parsed.language ?? null,
            words,
          } satisfies TranscriptionResult;
        }).pipe(Effect.scoped),
      );
    });

    return Service.of({ enabled, transcribeWords });
  });

/** Production `AlignmentProvider` configured from `MediaConfig`. */
export const layer: Layer.Layer<
  Service,
  never,
  MediaConfig.Service | MediaTools.Service | FileSystem.FileSystem | Path.Path
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* MediaConfig.Service;

    return yield* make({
      baseUrl: config.alignmentUrl,
      apiKey: config.alignmentApiKey,
      model: config.alignmentModel,
    });
  }),
);

/** Disabled `AlignmentProvider` for standalone or test setups without an alignment endpoint. */
export const layerDisabled: Layer.Layer<Service> = Layer.succeed(
  Service,
  Service.of({
    enabled: false,
    transcribeWords: () => Effect.fail(new AlignmentDisabled()),
  }),
);
