/**
 * Paced remote artist artwork client for `music.artistArtwork` jobs. Queries zero-key public
 * providers (Deezer, MusicBrainz -> Wikidata -> Wikimedia Commons, TheAudioDB) and optional
 * user-keyed Fanart.tv, corroborates artist identity against the library catalog, validates image
 * headers and dimensions, and returns validated raw bytes for local storage in ArtStore.
 */
import { Buffer } from "node:buffer";

import { ARTIST_ARTWORK_MAX_BYTES } from "@lar-media/contracts/artist-artwork";
import type { ArtistArtworkSlot } from "@lar-media/contracts/artist-artwork";
import type { ArtistArtworkTarget } from "@lar-media/contracts/models/music";
import {
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Predicate,
  Ref,
  Result,
  Schema,
  type Scope,
  Semaphore,
  Stream,
} from "effect";
import {
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import * as GuardedClient from "../../http/guarded-client.ts";
import { USER_AGENT, retryAfterOf } from "../provider-http.ts";
import { validateRemoteBanner, validateRemotePortrait } from "./image-validate.ts";
import {
  albumsToSearch,
  type ArtistLibraryCatalog,
  isExactArtistNameMatch,
  pickDisambiguatedCandidate,
} from "./matching.ts";

/** A provider could not answer: lookups pause for `pauseMs` and retry later. */
class ArtistArtworkUnavailable extends Schema.TaggedError<
  ArtistArtworkUnavailable,
  { readonly brand: unique symbol }
>()("ArtistArtworkUnavailable", {
  provider: Schema.String,
  reason: Schema.Literals(["network", "timeout", "server_error", "rate_limited", "rejected"]),
  status: Schema.NullOr(Schema.Finite),
  pauseMs: Schema.Finite,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Artist artwork provider ${this.provider} unavailable: ${this.reason}${
      this.status === null ? "" : ` (HTTP ${String(this.status)})`
    }`;
  }
}

/** A provider answered with JSON or payloads that could not be decoded. */
class ArtistArtworkMalformed extends Schema.TaggedError<
  ArtistArtworkMalformed,
  { readonly brand: unique symbol }
>()("ArtistArtworkMalformed", {
  provider: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Artist artwork provider ${this.provider} sent unreadable data: ${this.detail}`;
  }
}

/** One validated image fetched from a remote provider, ready for local storage in ArtStore. */
interface FetchedArtistImage {
  readonly bytes: Uint8Array;
  readonly provider: string;
}

/** Why a provider that could still fill a slot gave no usable answer. */
type ArtistArtworkTrouble = ArtistArtworkUnavailable | ArtistArtworkMalformed;

/** What a remote artist lookup found for the slots it was asked for. */
export interface ArtistArtworkLookupResult {
  readonly portrait: FetchedArtistImage | null;
  readonly cover: FetchedArtistImage | null;
  /**
   * The trouble that left a slot empty, so asking again may still fill it; null when every slot
   * was filled or every provider answered that it has nothing.
   */
  readonly trouble: ArtistArtworkTrouble | null;
}

/** Configurable provider endpoints, pacing intervals, and body limits. */
export interface Options {
  readonly deezerBaseUrl: string;
  readonly musicBrainzBaseUrl: string;
  readonly wikidataBaseUrl: string;
  readonly wikimediaBaseUrl: string;
  readonly audioDbBaseUrl: string;
  readonly fanartBaseUrl: string;
  readonly userAgent: string;
  readonly deezerGap: Duration.Duration;
  readonly musicBrainzGap: Duration.Duration;
  readonly wikimediaGap: Duration.Duration;
  readonly audioDbGap: Duration.Duration;
  readonly fanartGap: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly failurePause: Duration.Duration;
  readonly maxFailurePause: Duration.Duration;
  readonly maxJsonBytes: number;
  readonly maxImageBytes: number;
}

/** Remote artist artwork lookups, paced per provider. */
export interface Interface {
  /**
   * Finds the portrait and cover `target` needs, asking providers in order until each slot is
   * filled. Runs `before` ahead of every provider request, so turning off remote lookups or a
   * stale job stops further network traffic at once. A provider's trouble never fails the lookup:
   * it comes back beside whatever was found.
   */
  readonly lookup: <E, R>(
    target: ArtistArtworkTarget,
    before: Effect.Effect<void, E, R>,
  ) => Effect.Effect<ArtistArtworkLookupResult, E, R>;
}

/** Remote artist artwork provider client. */
export class ArtistArtworkClient extends Context.Service<ArtistArtworkClient, Interface>()(
  "@lar-media/server/ArtistArtworkClient",
) {}

const MAX_CANDIDATES = 3;

const MAX_IMAGE_REDIRECTS = 3;

const MAX_FANART_URLS = 5;

/** TheAudioDB's documented free key, used when the household has set none. */
const AUDIO_DB_FREE_KEY = "123";

const MAX_AUDIO_DB_ALBUMS = 3;

const DEEZER_QUOTA_EXCEEDED = 4;

const DEEZER_BUSY = 700;

const DEEZER_NO_DATA = 800;

const DEEZER_PLACEHOLDER_HASH = "d41d8cd98f00b204e9800998ecf8427e";

const DEEZER_EMPTY_HASH = /\/images\/artist\/\/+/u;

const DEEZER_UNHASHED = /\/images\/artist\/\d+x\d+-[^/]+$/u;

const WIKIDATA_QID = /\/(Q\d+)(?:[/?#]|$)/u;

const WIKIMEDIA_FILE = /\/wiki\/(File:[^?#]+)/u;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

type ProviderName = "deezer" | "musicbrainz" | "wikidata" | "wikimedia" | "theaudiodb" | "fanarttv";

/**
 * Providers asked with a key. A refused key answers nothing until an admin changes it, and the core
 * asks again then; any other provider's refusal is trouble that may pass.
 */
const KEYED: ReadonlySet<ProviderName> = new Set(["theaudiodb", "fanarttv"]);

/** A provider would not answer now. The gate turns it into `ArtistArtworkUnavailable`. */
class ProviderRefusal extends Data.TaggedError("ProviderRefusal")<{
  readonly reason: ArtistArtworkUnavailable["reason"];
  readonly status: number | null;
  readonly retryAfter?: string | undefined;
  readonly cause?: unknown;
}> {}

/** The body is longer than the request allows. */
class BodyTooLarge extends Data.TaggedError("BodyTooLarge") {}

const refusalOf = (status: number, retryAfter: string | undefined): ProviderRefusal =>
  new ProviderRefusal({
    reason: status === 429 ? "rate_limited" : status >= 500 ? "server_error" : "rejected",
    status,
    retryAfter,
  });

const readBounded = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.gen(function* () {
    const parts: Array<Uint8Array> = [];
    let size = 0;

    yield* Stream.runForEach(body, (chunk) => {
      size += chunk.byteLength;
      parts.push(chunk);

      return size > limit ? Effect.fail(new BodyTooLarge()) : Effect.void;
    });

    const bytes = Buffer.concat(parts);

    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  });

/** True when `url` is Deezer's blank artist silhouette placeholder rather than a real photo. */
const isDeezerPlaceholderUrl = (url: string): boolean => {
  const trimmed = url.trim();

  if (trimmed.length === 0) return true;

  return (
    trimmed.includes(DEEZER_PLACEHOLDER_HASH) ||
    DEEZER_EMPTY_HASH.test(trimmed) ||
    DEEZER_UNHASHED.test(trimmed)
  );
};

// Provider response schemas.

const DeezerError = Schema.optionalKey(Schema.Struct({ code: Schema.Finite }));

const DeezerSearchResponse = Schema.fromJsonString(
  Schema.Struct({
    error: DeezerError,
    data: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.Finite,
          name: Schema.String,
          picture_xl: Schema.optionalKey(Schema.NullOr(Schema.String)),
          picture_big: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);

const DeezerTitlesResponse = Schema.fromJsonString(
  Schema.Struct({
    error: DeezerError,
    data: Schema.optionalKey(Schema.Array(Schema.Struct({ title: Schema.String }))),
  }),
);

const MusicBrainzSearchResponse = Schema.fromJsonString(
  Schema.Struct({
    artists: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
        }),
      ),
    ),
  }),
);

const MusicBrainzArtistResponse = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    relations: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          type: Schema.optionalKey(Schema.String),
          url: Schema.optionalKey(
            Schema.Struct({
              resource: Schema.optionalKey(Schema.String),
            }),
          ),
        }),
      ),
    ),
    "release-groups": Schema.optionalKey(
      Schema.Array(Schema.Struct({ title: Schema.optionalKey(Schema.String) })),
    ),
  }),
);

const WikidataEntityResponse = Schema.fromJsonString(
  Schema.Struct({
    entities: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          claims: Schema.optionalKey(
            Schema.Struct({
              P18: Schema.optionalKey(
                Schema.Array(
                  Schema.Struct({
                    mainsnak: Schema.optionalKey(
                      Schema.Struct({
                        datavalue: Schema.optionalKey(
                          Schema.Struct({
                            value: Schema.optionalKey(Schema.Unknown),
                          }),
                        ),
                      }),
                    ),
                  }),
                ),
              ),
            }),
          ),
        }),
      ),
    ),
  }),
);

const WikimediaImageInfoResponse = Schema.fromJsonString(
  Schema.Struct({
    query: Schema.optionalKey(
      Schema.Struct({
        pages: Schema.optionalKey(
          Schema.Record(
            Schema.String,
            Schema.Struct({
              imageinfo: Schema.optionalKey(
                Schema.Array(
                  Schema.Struct({
                    thumburl: Schema.optionalKey(Schema.String),
                    url: Schema.optionalKey(Schema.String),
                    mime: Schema.optionalKey(Schema.String),
                  }),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  }),
);

const AudioDbSearchResponse = Schema.fromJsonString(
  Schema.Struct({
    artists: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          idArtist: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strArtist: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strMusicBrainzID: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strArtistThumb: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strArtistFanart: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strArtistFanart2: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strArtistFanart3: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strArtistWideThumb: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);

const AudioDbAlbumsResponse = Schema.fromJsonString(
  Schema.Struct({
    album: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          idArtist: Schema.optionalKey(Schema.NullOr(Schema.String)),
          strAlbum: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);

const FanartEntry = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  likes: Schema.optionalKey(Schema.String),
});

const FanartResponse = Schema.fromJsonString(
  Schema.Struct({
    artistbackground: Schema.optionalKey(Schema.Array(FanartEntry)),
    artistthumb: Schema.optionalKey(Schema.Array(FanartEntry)),
  }),
);

const nonEmpty = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

const validMbid = (value: string | null | undefined): string | null => {
  const trimmed = nonEmpty(value);

  return trimmed !== null && UUID_PATTERN.test(trimmed) ? trimmed : null;
};

const escapeLucene = (text: string): string => text.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

const decodeFileTitle = (encoded: string): string => {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
};

const sortedFanartUrls = (
  entries: ReadonlyArray<{
    readonly url?: string | undefined;
    readonly likes?: string | undefined;
  }>,
): ReadonlyArray<string> =>
  entries
    .flatMap((entry) => {
      const url = nonEmpty(entry.url);

      if (url === null) return [];

      const likes = Number(entry.likes ?? "0");

      return [{ url, likes: Number.isFinite(likes) ? likes : 0 }];
    })
    .toSorted((left, right) => right.likes - left.likes)
    .slice(0, MAX_FANART_URLS)
    .map((entry) => entry.url);

/** The addresses one artist's images may be at, best first, by the slot they fit. */
type ImageUrls = Readonly<Record<ArtistArtworkSlot, ReadonlyArray<string>>>;

/** What a lookup asks providers with: paced requests that run its `before` ahead of each. */
interface Fetcher<E, R> {
  /** Reads JSON, null when the provider has nothing at `url`. `troubleOf` finds errors sent as 200. */
  readonly json: <A>(
    provider: ProviderName,
    url: string,
    schema: Schema.Codec<A, string>,
    troubleOf?: (answer: A) => ProviderRefusal | ArtistArtworkMalformed | null,
  ) => Effect.Effect<A | null, ArtistArtworkTrouble | E, R>;
  /** The first of `urls` that downloads and passes `validate`, or null. */
  readonly image: (
    provider: ProviderName,
    urls: ReadonlyArray<string>,
    validate: (bytes: Uint8Array) => Result.Result<unknown, string>,
  ) => Effect.Effect<FetchedArtistImage | null, ArtistArtworkTrouble | E, R>;
}

const deezerTrouble = ({ error }: { readonly error?: { readonly code: number } | undefined }) => {
  if (error === undefined || error.code === DEEZER_NO_DATA) return null;

  if (error.code === DEEZER_QUOTA_EXCEEDED) {
    return new ProviderRefusal({ reason: "rate_limited", status: null });
  }

  return error.code === DEEZER_BUSY
    ? new ProviderRefusal({ reason: "server_error", status: null })
    : new ArtistArtworkMalformed({ provider: "deezer", detail: `error code ${error.code}` });
};

const deezerImages = Effect.fnUntraced(function* <E, R>(
  fetcher: Fetcher<E, R>,
  baseUrl: string,
  library: ArtistLibraryCatalog,
) {
  const titles = (path: string) =>
    fetcher
      .json("deezer", `${baseUrl}/artist/${path}?limit=50`, DeezerTitlesResponse, deezerTrouble)
      .pipe(Effect.map((answer) => (answer?.data ?? []).map(({ title }) => title)));

  const search = yield* fetcher.json(
    "deezer",
    `${baseUrl}/search/artist?q=${encodeURIComponent(library.artistName)}&limit=10`,
    DeezerSearchResponse,
    deezerTrouble,
  );

  const candidates = yield* Effect.forEach(
    (search?.data ?? [])
      .filter((artist) => isExactArtistNameMatch(library.artistName, artist.name))
      .slice(0, MAX_CANDIDATES),
    Effect.fnUntraced(function* (artist) {
      const albums = yield* titles(`${artist.id}/albums`);
      const tracks = yield* titles(`${artist.id}/top`);

      return { artist, albums, tracks };
    }),
  );

  const winner = pickDisambiguatedCandidate(library, candidates)?.artist;

  const portrait = [winner?.picture_xl, winner?.picture_big].flatMap((url) => nonEmpty(url) ?? []);

  return { portrait: portrait.filter((url) => !isDeezerPlaceholderUrl(url)), cover: [] };
});

const musicBrainzArtist = Effect.fnUntraced(function* <E, R>(
  fetcher: Fetcher<E, R>,
  baseUrl: string,
  library: ArtistLibraryCatalog,
) {
  const query = encodeURIComponent(`artist:"${escapeLucene(library.artistName)}"`);

  const search = yield* fetcher.json(
    "musicbrainz",
    `${baseUrl}/ws/2/artist?query=${query}&fmt=json&limit=5`,
    MusicBrainzSearchResponse,
  );

  const details = yield* Effect.forEach(
    (search?.artists ?? [])
      .filter((artist) => isExactArtistNameMatch(library.artistName, artist.name))
      .slice(0, MAX_CANDIDATES),
    ({ id }) =>
      fetcher.json(
        "musicbrainz",
        `${baseUrl}/ws/2/artist/${encodeURIComponent(id)}?inc=url-rels+release-groups&fmt=json`,
        MusicBrainzArtistResponse,
      ),
  );

  const winner = pickDisambiguatedCandidate(
    library,
    details
      .filter((detail) => detail !== null)
      .map((detail) => ({
        artist: detail,
        albums: (detail["release-groups"] ?? []).flatMap(({ title }) => title ?? []),
        tracks: [],
      })),
  )?.artist;

  if (winner === undefined) return null;

  const linked = (type: string, pattern: RegExp): string | null =>
    (winner.relations ?? []).flatMap((relation) =>
      relation.type === type ? (pattern.exec(relation.url?.resource ?? "")?.[1] ?? []) : [],
    )[0] ?? null;

  const file = linked("image", WIKIMEDIA_FILE);

  return {
    mbid: validMbid(winner.id),
    fileTitle: file === null ? null : decodeFileTitle(file),
    wikidataId: linked("wikidata", WIKIDATA_QID),
  };
});

const commonsImage = Effect.fnUntraced(function* <E, R>(
  fetcher: Fetcher<E, R>,
  options: Options,
  artist: { readonly fileTitle: string | null; readonly wikidataId: string | null },
) {
  let { fileTitle } = artist;

  if (fileTitle === null && artist.wikidataId !== null) {
    const entity = yield* fetcher.json(
      "wikidata",
      `${options.wikidataBaseUrl}/wiki/Special:EntityData/${artist.wikidataId}.json`,
      WikidataEntityResponse,
    );

    const file = (entity?.entities?.[artist.wikidataId]?.claims?.P18 ?? [])
      .map((claim) => claim.mainsnak?.datavalue?.value)
      .filter(Predicate.isString)
      .find((value) => value.trim().length > 0);

    if (file !== undefined) fileTitle = file.startsWith("File:") ? file : `File:${file}`;
  }

  if (fileTitle === null) return null;

  const info = yield* fetcher.json(
    "wikimedia",
    `${options.wikimediaBaseUrl}/w/api.php?action=query&titles=${encodeURIComponent(
      fileTitle,
    )}&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=1600&format=json`,
    WikimediaImageInfoResponse,
  );

  const image = Object.values(info?.query?.pages ?? {}).flatMap((page) => page.imageinfo ?? [])[0];
  const url = nonEmpty(image?.thumburl) ?? nonEmpty(image?.url);

  return url === null || image?.mime?.toLowerCase() === "image/svg+xml"
    ? null
    : yield* fetcher.image("wikimedia", [url], (bytes) =>
        Result.orElse(validateRemotePortrait(bytes), () => validateRemoteBanner(bytes)),
      );
});

const audioDbArtist = Effect.fnUntraced(function* <E, R>(
  fetcher: Fetcher<E, R>,
  baseUrl: string,
  apiKey: string | null,
  library: ArtistLibraryCatalog,
) {
  const base = `${baseUrl}/api/v1/json/${encodeURIComponent(nonEmpty(apiKey) ?? AUDIO_DB_FREE_KEY)}`;
  const named = `s=${encodeURIComponent(library.artistName)}`;

  const search = yield* fetcher.json(
    "theaudiodb",
    `${base}/search.php?${named}`,
    AudioDbSearchResponse,
  );

  const artists = (search?.artists ?? [])
    .filter((artist) => isExactArtistNameMatch(library.artistName, artist.strArtist ?? ""))
    .slice(0, MAX_CANDIDATES);

  if (artists.length === 0) return null;

  const found: Array<{ readonly idArtist: string | null; readonly title: string }> = [];

  const pick = () =>
    pickDisambiguatedCandidate(
      library,
      artists.map((artist) => ({
        artist,
        albums: found.flatMap(({ idArtist, title }) =>
          idArtist !== null && idArtist === artist.idArtist ? [title] : [],
        ),
        tracks: [],
      })),
    )?.artist;

  let winner = pick();

  // The free key lists one album per artist, so ask for the library's own albums by name.
  for (const album of albumsToSearch(library.albums, MAX_AUDIO_DB_ALBUMS)) {
    if (winner !== undefined) break;

    const answer = yield* fetcher.json(
      "theaudiodb",
      `${base}/searchalbum.php?${named}&a=${encodeURIComponent(album)}`,
      AudioDbAlbumsResponse,
    );

    for (const { idArtist, strAlbum } of answer?.album ?? []) {
      found.push({ idArtist: idArtist ?? null, title: strAlbum ?? "" });
    }

    winner = pick();
  }

  if (winner === undefined) return null;

  return {
    mbid: validMbid(winner.strMusicBrainzID),
    portrait: [nonEmpty(winner.strArtistThumb) ?? []].flat(),
    cover: [
      winner.strArtistFanart,
      winner.strArtistWideThumb,
      winner.strArtistFanart2,
      winner.strArtistFanart3,
    ].flatMap((url) => nonEmpty(url) ?? []),
  };
});

const VALIDATE = { portrait: validateRemotePortrait, cover: validateRemoteBanner };

const isTrouble = (error: unknown): error is ArtistArtworkTrouble =>
  error instanceof ArtistArtworkUnavailable || error instanceof ArtistArtworkMalformed;

const pauseOf = (trouble: ArtistArtworkTrouble): number =>
  Predicate.isTagged(trouble, "ArtistArtworkUnavailable") ? trouble.pauseMs : -1;

/** The trouble to report: the longest pause, so the next try finds every provider answering. */
const worstOf = (
  troubles: ReadonlyArray<ArtistArtworkTrouble | null>,
): ArtistArtworkTrouble | null =>
  troubles
    .filter((trouble) => trouble !== null)
    .toSorted((left, right) => pauseOf(right) - pauseOf(left))[0] ?? null;

// Request URLs carry API keys. An `HttpClientError` and a client span both name the URL, so only
// the socket's own error goes on, and no span is made.
const networkRefusal = ({ reason }: HttpClientError.HttpClientError) =>
  new ProviderRefusal({
    reason: "network",
    status: null,
    cause: "cause" in reason ? reason.cause : undefined,
  });

const bodyOf = (response: HttpClientResponse.HttpClientResponse, limit: number) =>
  readBounded(response.stream.pipe(Stream.mapError(networkRefusal)), limit);

/** When a provider may be asked next. `refusal` is why it is paused, null when it answered last. */
interface ProviderGate {
  readonly nextAt: number;
  readonly failures: number;
  readonly refusal: ArtistArtworkUnavailable | null;
}

/** Builds a paced `ArtistArtworkClient` over the `HttpClient` with configurable endpoints and limits. */
export const make = Effect.fnUntraced(function* (options: Options) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);

  const makeGate = Effect.fnUntraced(function* (gap: Duration.Duration) {
    return {
      permit: yield* Semaphore.make(1),
      state: yield* Ref.make<ProviderGate>({ nextAt: 0, failures: 0, refusal: null }),
      gapMs: Duration.toMillis(gap),
    };
  });

  const gates = yield* Effect.all({
    deezer: makeGate(options.deezerGap),
    musicbrainz: makeGate(options.musicBrainzGap),
    wikidata: makeGate(options.wikimediaGap),
    wikimedia: makeGate(options.wikimediaGap),
    theaudiodb: makeGate(options.audioDbGap),
    fanarttv: makeGate(options.fanartGap),
  });

  const paced = <A, E, R>(
    provider: ProviderName,
    before: Effect.Effect<void, E, R>,
    request: Effect.Effect<A, ProviderRefusal | ArtistArtworkMalformed, Scope.Scope>,
  ): Effect.Effect<A, ArtistArtworkTrouble | E, R> => {
    const { permit, state, gapMs } = gates[provider];

    const answered = Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => Ref.set(state, { nextAt: now + gapMs, failures: 0, refusal: null })),
    );

    const refused = Effect.fnUntraced(function* ({
      reason,
      status,
      retryAfter,
      cause,
    }: ProviderRefusal) {
      const now = yield* Clock.currentTimeMillis;
      const { failures } = yield* Ref.get(state);
      const backoff = Duration.toMillis(options.failurePause) * 2 ** failures;
      const asked = retryAfter === undefined ? null : retryAfterOf(retryAfter, now);

      const pauseMs = Math.max(
        gapMs,
        Math.min(asked ?? backoff, Duration.toMillis(options.maxFailurePause)),
      );

      const refusal = new ArtistArtworkUnavailable({ provider, reason, status, pauseMs, cause });

      yield* Ref.set(state, { nextAt: now + pauseMs, failures: failures + 1, refusal });

      return yield* refusal;
    });

    return permit.withPermits(1)(
      Effect.gen(function* () {
        const { nextAt, refusal } = yield* Ref.get(state);
        const waitMs = nextAt - (yield* Clock.currentTimeMillis);

        // Sleeping through a provider's pause could outlast the job's lease, so the job retries.
        if (refusal !== null && waitMs > gapMs) {
          const { reason, status } = refusal;

          return yield* new ArtistArtworkUnavailable({ provider, reason, status, pauseMs: waitMs });
        }

        if (waitMs > 0) yield* Effect.sleep(Duration.millis(waitMs));
        yield* before;

        return yield* request.pipe(
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: options.timeout,
            orElse: () => Effect.fail(new ProviderRefusal({ reason: "timeout", status: null })),
          }),
          Effect.tap(() => answered),
          Effect.tapErrorTag("ArtistArtworkMalformed", () => answered),
          Effect.catchTag("ProviderRefusal", refused),
        );
      }),
    );
  };

  const send = (url: string, accept: string) =>
    client
      .execute(HttpClientRequest.get(url, { headers: { "user-agent": options.userAgent, accept } }))
      .pipe(
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.mapError(networkRefusal),
      );

  const readJson = Effect.fnUntraced(function* <A>(
    provider: ProviderName,
    url: string,
    schema: Schema.Codec<A, string>,
    troubleOf: (answer: A) => ProviderRefusal | ArtistArtworkMalformed | null,
  ) {
    const response = yield* send(url, "application/json");
    const { status } = response;

    if ((status === 401 || status === 403) && KEYED.has(provider)) {
      yield* Effect.logWarning("ArtistArtworkClient.key_refused").pipe(
        Effect.annotateLogs({ provider, status }),
      );

      return null;
    }

    if (status === 400 || status === 404) return null;

    if (status !== 200) return yield* refusalOf(status, response.headers["retry-after"]);

    const malformed = (detail: string, cause?: unknown) =>
      new ArtistArtworkMalformed({ provider, detail, cause });

    const bytes = yield* bodyOf(response, options.maxJsonBytes).pipe(
      Effect.catchTag("BodyTooLarge", () => Effect.fail(malformed("the answer is too long"))),
    );

    const answer = yield* Schema.decodeEffect(schema)(new TextDecoder().decode(bytes)).pipe(
      Effect.mapError((cause) => malformed("unexpected JSON", cause)),
    );

    const trouble = troubleOf(answer);

    return trouble === null ? answer : yield* trouble;
  });

  const readImage = Effect.fnUntraced(
    function* (raw: string) {
      let url = GuardedClient.publicHttpUrl(raw);

      for (let hop = 0; url !== null && hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
        const response = yield* send(url.href, "image/jpeg,image/png,image/webp,*/*;q=0.5");
        const { status, headers } = response;

        if (status === 200) return yield* bodyOf(response, options.maxImageBytes);

        if (status === 429 || status >= 500) {
          return yield* refusalOf(status, headers["retry-after"]);
        }

        // Any other answer is about this image, not the provider.
        if (!REDIRECT_STATUSES.has(status)) return null;
        const location = nonEmpty(headers["location"]);

        url = location === null ? null : GuardedClient.publicHttpUrl(location, url);
      }

      return null;
    },
    Effect.catchTag("BodyTooLarge", () => Effect.succeed(null)),
    Effect.catchIf(
      ({ cause }) => cause instanceof GuardedClient.AddressNotPublic,
      () => Effect.succeed(null),
    ),
  );

  const lookup = Effect.fn("ArtistArtworkClient.lookup")(function* <E, R>(
    target: ArtistArtworkTarget,
    before: Effect.Effect<void, E, R>,
  ): Effect.fn.Return<ArtistArtworkLookupResult, E, R> {
    const fetcher: Fetcher<E, R> = {
      json: (provider, url, schema, troubleOf = () => null) =>
        paced(provider, before, readJson(provider, url, schema, troubleOf)),
      image: Effect.fnUntraced(function* (provider, urls, validate) {
        for (const url of urls) {
          const bytes = yield* paced(provider, before, readImage(url));

          if (bytes !== null && Result.isSuccess(validate(bytes))) return { bytes, provider };
        }

        return null;
      }),
    };

    const deezer = deezerImages(fetcher, options.deezerBaseUrl, target);

    // Both slots draw on these, so each is asked at most once a lookup, troubles included.
    const audioDb = yield* Effect.cached(
      audioDbArtist(fetcher, options.audioDbBaseUrl, target.audioDbApiKey, target),
    );

    const musicBrainz = yield* Effect.cached(
      musicBrainzArtist(fetcher, options.musicBrainzBaseUrl, target),
    );

    const commons = yield* Effect.cached(
      Effect.flatMap(musicBrainz, (artist) =>
        artist === null ? Effect.succeed(null) : commonsImage(fetcher, options, artist),
      ),
    );

    const fanart = yield* Effect.cached(
      Effect.gen(function* () {
        const key = nonEmpty(target.fanartApiKey);

        if (key === null) return null;

        const known = yield* audioDb.pipe(Effect.catchIf(isTrouble, () => Effect.succeed(null)));
        const mbid = known?.mbid ?? (yield* musicBrainz)?.mbid ?? null;

        if (mbid === null) return null;

        const answer = yield* fetcher.json(
          "fanarttv",
          `${options.fanartBaseUrl}/v3/music/${mbid}?api_key=${encodeURIComponent(key)}`,
          FanartResponse,
        );

        return {
          portrait: sortedFanartUrls(answer?.artistthumb ?? []),
          cover: sortedFanartUrls(answer?.artistbackground ?? []),
        };
      }),
    );

    type Source = Effect.Effect<FetchedArtistImage | null, ArtistArtworkTrouble | E, R>;

    const from = (
      provider: ProviderName,
      images: Effect.Effect<ImageUrls | null, ArtistArtworkTrouble | E, R>,
      slot: ArtistArtworkSlot,
    ): Source =>
      Effect.flatMap(images, (urls) => fetcher.image(provider, urls?.[slot] ?? [], VALIDATE[slot]));

    const fromCommons = (slot: ArtistArtworkSlot): Source =>
      Effect.map(commons, (image) =>
        image !== null && Result.isSuccess(VALIDATE[slot](image.bytes)) ? image : null,
      );

    const sources: Readonly<Record<ArtistArtworkSlot, ReadonlyArray<Source>>> = {
      portrait: [
        from("deezer", deezer, "portrait"),
        fromCommons("portrait"),
        from("theaudiodb", audioDb, "portrait"),
        from("fanarttv", fanart, "portrait"),
      ],
      cover: [
        from("theaudiodb", audioDb, "cover"),
        from("fanarttv", fanart, "cover"),
        fromCommons("cover"),
      ],
    };

    const fill = Effect.fnUntraced(function* (slot: ArtistArtworkSlot, needed: boolean) {
      const troubles: Array<ArtistArtworkTrouble> = [];

      for (const source of needed ? sources[slot] : []) {
        const image = yield* source.pipe(
          Effect.catchIf(isTrouble, (trouble) => {
            troubles.push(trouble);

            return Effect.succeed(null);
          }),
        );

        if (image !== null) return { image, trouble: null };
      }

      return { image: null, trouble: worstOf(troubles) };
    });

    const portrait = yield* fill("portrait", target.needsPortrait);
    const cover = yield* fill("cover", target.needsCover);

    return {
      portrait: portrait.image,
      cover: cover.image,
      trouble: worstOf([portrait.trouble, cover.trouble]),
    };
  });

  return ArtistArtworkClient.of({ lookup });
});

/** Production provider endpoints, polite pacing intervals, and response limits. */
const productionOptions: Options = {
  deezerBaseUrl: "https://api.deezer.com",
  musicBrainzBaseUrl: "https://musicbrainz.org",
  wikidataBaseUrl: "https://www.wikidata.org",
  wikimediaBaseUrl: "https://commons.wikimedia.org",
  audioDbBaseUrl: "https://www.theaudiodb.com",
  fanartBaseUrl: "https://webservice.fanart.tv",
  userAgent: USER_AGENT,
  deezerGap: Duration.millis(350),
  musicBrainzGap: Duration.millis(1100),
  wikimediaGap: Duration.millis(500),
  audioDbGap: Duration.millis(2100),
  fanartGap: Duration.millis(500),
  timeout: Duration.seconds(12),
  failurePause: Duration.seconds(30),
  maxFailurePause: Duration.hours(1),
  maxJsonBytes: 4 * 1024 * 1024,
  maxImageBytes: ARTIST_ARTWORK_MAX_BYTES,
};

/** `ArtistArtworkClient` over public addresses only, with production endpoints and pacing. */
export const layer: Layer.Layer<ArtistArtworkClient> = Layer.effect(
  ArtistArtworkClient,
  make(productionOptions),
).pipe(Layer.provide(GuardedClient.layer));
