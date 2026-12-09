import {
  ClientConfigResponse,
  HealthResponse,
  MEDIA_ROUTES,
} from "@lar-media/contracts/media-playback";
import { Release } from "@lar-media/contracts/release";
import { Option, Schema, Struct } from "effect";

/** Where this install connects. */
export interface ServerConnection {
  /** The media service, such as `https://cinema.home`, which also takes every sign-in. */
  readonly mediaUrl: string;
  /** The core's Convex deployment, such as `https://cinema.home/convex`. */
  readonly convexUrl: string;
  /** The movies web client, such as `https://cinema.home/movies`, for links the apps share. */
  readonly moviesUrl: string;
}

/** Why connecting to an address failed. */
export type ConnectFailure =
  /** The text is not an address. */
  | "invalid"
  /** Nothing answered, or it answered but is not a Lar server. */
  | "unreachable"
  /**
   * A Lar server that does not say where its account server is (no public Convex URL
   * configured, or a version without `/api/client-config`); Connection Details still works.
   */
  | "needsDetails"
  /** The media service answered and named its account server, but that address doesn't answer. */
  | "accountsUnreachable";

const hasSchemePrefix = /^[a-z][a-z\d+.-]*:\/\//iu;

/** The host and port people recognize, such as `cinema.home` or `192.168.1.20:8080`. */
export const displayHost = (url: string): string =>
  url.replace(hasSchemePrefix, "").replace(/\/.*$/u, "");

/**
 * Turns typed text into a base URL: trims it, adds `https://` when no scheme is given, and drops
 * trailing slashes. Null when it is not an http or https URL.
 */
export const normalizeServerUrl = (text: string): string | null => {
  const trimmed = text.trim();

  if (trimmed === "") return null;

  const withScheme = hasSchemePrefix.test(trimmed) ? trimmed : `https://${trimmed}`;

  try {
    const url = new URL(withScheme);

    if (url.protocol !== "http:" && url.protocol !== "https:") return null;

    return `${url.origin}${url.pathname}`.replace(/\/+$/u, "");
  } catch {
    return null;
  }
};

/**
 * Whether two media service addresses name the same server. An address without a scheme matches
 * either `https` or `http`, as discovery tries both.
 */
export const sameServer = (left: string, right: string): boolean => {
  const a = normalizeServerUrl(left);
  const b = normalizeServerUrl(right);

  if (a === null || b === null) return false;

  return hasSchemePrefix.test(left.trim()) && hasSchemePrefix.test(right.trim())
    ? a === b
    : a.replace(hasSchemePrefix, "") === b.replace(hasSchemePrefix, "");
};

const TIMEOUT_MS = 5000;

/**
 * Sends one request: the global `fetch`, or another with its shape, such as Electron's `net.fetch`,
 * which trusts the system's certificates and proxy as the app's pages do.
 */
export type Fetch = (url: string, init: { readonly signal: AbortSignal }) => Promise<Response>;

/** The JSON body of a success answer from `url`, or none when nothing answers that way in time. */
const getJson = async (url: string, send: Fetch = fetch): Promise<Option.Option<unknown>> => {
  try {
    const response = await send(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });

    return response.ok ? Option.some(await response.json()) : Option.none();
  } catch {
    return Option.none();
  }
};

const decoderOf = <A>(schema: Schema.Codec<A, unknown>) =>
  Schema.decodeUnknownOption(Schema.toCodecJson(schema));

/** What connecting to an address found. */
export type ConnectResult =
  | { readonly ok: true; readonly connection: ServerConnection }
  | { readonly ok: false; readonly failure: ConnectFailure };

const convexAnswers = async (convexUrl: string): Promise<boolean> => {
  try {
    const response = await fetch(`${convexUrl}/version`, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    return response.ok;
  } catch {
    return false;
  }
};

/** What a Lar server's health check says, once it answered as one. */
export interface Health {
  /** The release the server runs; none when it names none this app can read. */
  readonly release: Option.Option<Release>;
  /**
   * The whole report; none when this app can't read it, such as a newer server's that names a
   * value this app doesn't know.
   */
  readonly report: Option.Option<HealthResponse>;
}

/** A health answer counts as a Lar server's when it has a success status and `"status": "ok"`. */
const decodeAnswer = decoderOf(HealthResponse.mapFields(Struct.pick(["status"])));

/** The health check names its release as text; this app reads it as a release it can compare. */
const decodeRelease = decoderOf(Schema.Struct({ release: Release }));

const decodeReport = decoderOf(HealthResponse);

/**
 * The health of the Lar server at `mediaUrl`, asked with `send`, or none when it does not answer
 * as one. A report this app can't read in full, such as a newer server's, still counts as an
 * answer.
 */
export const readHealth = async (
  mediaUrl: string,
  send: Fetch = fetch,
): Promise<Option.Option<Health>> =>
  Option.flatMap(await getJson(`${mediaUrl}${MEDIA_ROUTES.health}`, send), (body) =>
    Option.as(decodeAnswer(body), {
      release: Option.map(decodeRelease(body), ({ release }) => release),
      report: decodeReport(body),
    }),
  );

const mediaAnswers = async (mediaUrl: string): Promise<boolean> =>
  Option.isSome(await readHealth(mediaUrl));

/**
 * The addresses typed `text` may mean, in the order to try them: its normalized URL, then the same
 * over http when it names no scheme. Null when it is not an address.
 */
export const candidatesFor = (text: string): ReadonlyArray<string> | null => {
  const normalized = normalizeServerUrl(text);

  if (normalized === null) return null;

  return hasSchemePrefix.test(text.trim())
    ? [normalized]
    : [normalized, normalized.replace(/^https:/u, "http:")];
};

const firstAnswering = async (
  candidates: ReadonlyArray<string>,
  answers: (url: string) => Promise<boolean>,
): Promise<string | null> => {
  const probes = candidates.map(answers);

  const from = async (index: number): Promise<string | null> => {
    const candidate = candidates[index];
    const probe = probes[index];

    if (candidate === undefined || probe === undefined) return null;

    return (await probe) ? candidate : from(index + 1);
  };

  return from(0);
};

const authorityPattern = /^(https?:\/\/)(\[[^\]]+\]|[^:/]+)(:\d+)?(.*)$/u;

const isLoopback = (host: string): boolean =>
  host === "localhost" || host === "[::1]" || host.startsWith("127.");

/**
 * An address the server advertised, as this phone reaches it. A server that names a loopback
 * address, like the Compose default `http://localhost:3210`, means the machine its media service
 * runs on, so the host becomes the media service's and the scheme, port, and path stay.
 */
export const reachableUrl = (convexUrl: string, mediaUrl: string): string => {
  const convex = authorityPattern.exec(convexUrl);
  const media = authorityPattern.exec(mediaUrl);
  const convexHost = convex?.[2];
  const mediaHost = media?.[2];

  if (convex === null || convexHost === undefined || mediaHost === undefined) return convexUrl;

  if (!isLoopback(convexHost) || isLoopback(mediaHost)) return convexUrl;

  return `${convex[1] ?? ""}${mediaHost}${convex[3] ?? ""}${convex[4] ?? ""}`;
};

/** The movies web client beside the media service at `mediaUrl`, where installs serve it. */
export const moviesUrlBeside = (mediaUrl: string): string => `${mediaUrl}/movies`;

/**
 * Only the fields of `/api/client-config` the app connects with, so a newer server's other fields
 * never stop it.
 */
const decodeConnectionDetails = decoderOf(
  ClientConfigResponse.mapFields(Struct.pick(["convexUrl", "moviesUrl"])),
);

/**
 * Checks that `text` is a Lar server, asks its `/api/client-config` where the core and the
 * movies web client live, and probes the core.
 */
export const discoverServer = async (text: string): Promise<ConnectResult> => {
  const candidates = candidatesFor(text);

  if (candidates === null) return { ok: false, failure: "invalid" };

  const configs = candidates.map(async (url) =>
    Option.flatMap(await getJson(`${url}${MEDIA_ROUTES.clientConfig}`), decodeConnectionDetails),
  );

  const mediaUrl = await firstAnswering(candidates, mediaAnswers);
  const config = configs[candidates.findIndex((url) => url === mediaUrl)];

  if (mediaUrl === null || config === undefined) return { ok: false, failure: "unreachable" };

  const answered = await config;

  const advertised = Option.flatMapNullishOr(answered, (value) =>
    normalizeServerUrl(value.convexUrl ?? ""),
  );

  if (Option.isNone(advertised)) return { ok: false, failure: "needsDetails" };

  const convexUrl = reachableUrl(advertised.value, mediaUrl);

  const moviesUrl = Option.match(
    Option.flatMapNullishOr(answered, (value) => normalizeServerUrl(value.moviesUrl ?? "")),
    {
      onNone: () => moviesUrlBeside(mediaUrl),
      onSome: (advertisedMovies) => reachableUrl(advertisedMovies, mediaUrl),
    },
  );

  return (await convexAnswers(convexUrl))
    ? { ok: true, connection: { mediaUrl, convexUrl, moviesUrl } }
    : { ok: false, failure: "accountsUnreachable" };
};

/**
 * Checks both addresses typed on Connection Details: the media service must answer its health
 * check and the account server its version endpoint. Each address without a scheme tries https,
 * then http.
 */
export const connectManually = async (
  mediaText: string,
  convexText: string,
): Promise<ConnectResult> => {
  const mediaCandidates = candidatesFor(mediaText);
  const convexCandidates = candidatesFor(convexText);

  if (mediaCandidates === null || convexCandidates === null) {
    return { ok: false, failure: "invalid" };
  }

  const [mediaUrl, convexUrl] = await Promise.all([
    firstAnswering(mediaCandidates, mediaAnswers),
    firstAnswering(convexCandidates, convexAnswers),
  ]);

  if (mediaUrl === null) return { ok: false, failure: "unreachable" };

  if (convexUrl === null) return { ok: false, failure: "accountsUnreachable" };

  return { ok: true, connection: { mediaUrl, convexUrl, moviesUrl: moviesUrlBeside(mediaUrl) } };
};

const FAILURE_LINES = {
  invalid: "Enter a server address, such as https://cinema.home.",
  unreachable: "Can't reach a Lar server at that address.",
  needsDetails: "This server doesn't share its account server. Enter its connection details.",
  accountsUnreachable: "Can't reach this server's account server. Check its connection details.",
} as const satisfies Record<ConnectFailure, string>;

/** The line each failure shows under the field. */
export const describeConnectFailure = (failure: ConnectFailure): string => FAILURE_LINES[failure];
