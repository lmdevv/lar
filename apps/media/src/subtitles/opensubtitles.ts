import { Buffer } from "node:buffer";
import { Internal, InvalidArgs, RateLimited } from "@lar-media/contracts/errors";
import { SubtitleMatch } from "@lar-media/contracts/models/catalog";
import type { serverFunctions } from "@lar-media/contracts/server-functions";
import { Effect, Redacted, Schema } from "effect";
import { RELEASE } from "../release.ts";

const DEFAULT_API = "https://api.opensubtitles.com/api/v1";

const failed = () =>
  new Internal({
    message: "OpenSubtitles could not provide subtitles. Check the server key or try again later.",
  });

const matches = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        attributes: Schema.Struct({
          language: Schema.String,
          hearing_impaired: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
          moviehash_match: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
          files: Schema.Array(
            Schema.Struct({ file_id: SubtitleMatch.fields.providerId, file_name: Schema.String }),
          ),
        }),
      }),
    ),
  }),
);

const link = Schema.fromJsonString(Schema.Struct({ link: Schema.String }));

const request = Effect.fn("OpenSubtitles.request")(function* (
  url: string,
  key?: Redacted.Redacted,
  body?: string,
) {
  const response = yield* Effect.tryPromise({
    try: async (signal) => {
      const headers = new Headers({ "User-Agent": `Lar v${RELEASE}` });

      if (key !== undefined) {
        headers.set("Api-Key", Redacted.value(key));
        headers.set("Accept", "application/json");
        headers.set("Content-Type", "application/json");
      }

      const result = await fetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
        redirect: "error",
        headers,
        method: body === undefined ? "GET" : "POST",
        body: body ?? null,
      });

      if (!result.ok || result.body === null) {
        await result.body?.cancel();

        return { status: result.status, text: null };
      }

      const chunks: Array<Uint8Array> = [];
      let bytes = 0;
      const stream: ReadableStream<Uint8Array> = result.body;
      const reader = stream.getReader();

      const read = async (): Promise<boolean> => {
        const chunk = await reader.read();

        if (chunk.done) return true;
        bytes += chunk.value.byteLength;

        if (bytes > 2 * 1024 * 1024) {
          await reader.cancel();

          return false;
        }

        chunks.push(chunk.value);

        return read();
      };

      if (!(await read())) return { status: result.status, text: null };

      return {
        status: result.status,
        text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      };
    },
    catch: failed,
  });

  if (response.status === 429 || response.status === 406)
    return yield* new RateLimited({
      message: "OpenSubtitles request limit reached. Try again later.",
    });

  if (response.text === null) return yield* failed();

  return response.text;
});

type Target = typeof serverFunctions.subtitleTarget.result.Type;

/** Optional search parameters for OpenSubtitles queries. */
export interface SearchOptions {
  readonly language?: string | undefined;
  readonly moviehash?: string | undefined;
  readonly baseUrl?: string | undefined;
}

/** Only send the title, episode coordinates, and optional file moviehash on explicit requests. */
export const search = Effect.fn("OpenSubtitles.search")(function* (
  key: Redacted.Redacted,
  target: Target,
  options: SearchOptions = {},
) {
  const api = options.baseUrl ?? DEFAULT_API;

  const params = new URLSearchParams({
    query: target.name.toLowerCase(),
    type: target.episode === null ? "movie" : "episode",
  });

  if (options.language !== undefined) params.set("languages", options.language);

  if (options.moviehash !== undefined) params.set("moviehash", options.moviehash);

  if (target.episode !== null) {
    params.set("season_number", String(target.season));
    params.set("episode_number", String(target.episode));
  } else if (target.year !== null) params.set("year", String(target.year));

  // OpenSubtitles redirects searches unless the title is lowercase and the keys are sorted.
  params.sort();
  const text = yield* request(`${api}/subtitles?${params.toString()}`, key);
  const { data } = yield* Schema.decodeEffect(matches)(text).pipe(Effect.mapError(failed));

  const mapped: ReadonlyArray<typeof SubtitleMatch.Type> = data.flatMap(({ attributes }) =>
    attributes.files.map((file) => {
      const base = {
        providerId: file.file_id,
        language: attributes.language.slice(0, 12),
        title: file.file_name.slice(0, 120),
        hearingImpaired: attributes.hearing_impaired ?? false,
      };

      return attributes.moviehash_match === undefined || attributes.moviehash_match === null
        ? base
        : { ...base, moviehashMatch: attributes.moviehash_match };
    }),
  );

  // Rank exact moviehash matches first while preserving provider order within each group.
  const ranked = [
    ...mapped.filter((item) => item.moviehashMatch === true),
    ...mapped.filter((item) => item.moviehashMatch !== true),
  ];

  return ranked.slice(0, 50);
});

const allowedDownloadUrl = (url: URL, customBaseUrl?: string): boolean => {
  if (url.username !== "" || url.password !== "") return false;

  if (customBaseUrl !== undefined) {
    const base = URL.parse(customBaseUrl);

    return base !== null && url.origin === base.origin;
  }

  return (
    url.protocol === "https:" && url.hostname.endsWith(".opensubtitles.com") && url.port === ""
  );
};

/** The temporary file host receives no credentials. Never follow a redirect off the service. */
export const download = Effect.fn("OpenSubtitles.download")(function* (
  key: Redacted.Redacted,
  providerId: number,
  baseUrl?: string,
) {
  const api = baseUrl ?? DEFAULT_API;

  const answer = yield* request(
    `${api}/download`,
    key,
    JSON.stringify({ file_id: providerId, sub_format: "srt" }),
  );

  const data = yield* Schema.decodeEffect(link)(answer).pipe(Effect.mapError(failed));
  const url = URL.parse(data.link);

  if (url === null || !allowedDownloadUrl(url, baseUrl)) return yield* failed();
  const srt = yield* request(url.href);

  if (!/^[0-9]{1,3}:\d\d:\d\d,\d{3} --> /mu.test(srt))
    return yield* new InvalidArgs({ message: "OpenSubtitles did not return a readable SRT file." });

  return srt;
});
