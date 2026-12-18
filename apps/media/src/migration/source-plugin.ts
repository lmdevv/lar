import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";

import type { SegmentImport } from "@lar-media/contracts/models/migration-service";
import type { MediaSegment } from "@lar-media/contracts/segments";
import type { MigrationCredentials } from "@lar-media/contracts/models/migration";
import type { MetadataOverrides } from "@lar-media/contracts/models/catalog";
import type { MigrationSource } from "@lar-media/contracts/models/jobs";
import type { SourceFailureReason } from "@lar-media/contracts/models/migration";
import { Context, Effect, Match, Schema, type Scope } from "effect";
import { HttpClient, type HttpClientError } from "effect/http";

const SourcePermissions = Schema.Struct({
  hosts: Schema.Array(Schema.String),
  methods: Schema.Array(Schema.Literals(["GET", "POST"])),
  postPaths: Schema.Array(Schema.String),
  paths: Schema.Array(Schema.String),
});

/** Identity, role, and permissions of a migration-source plugin for one server. */
export const SourceManifest = Schema.Struct({
  id: Schema.Literals(["jellyfin", "plex"]),
  name: Schema.String,
  version: Schema.String,
  role: Schema.Literal("migration-source"),
  permissions: SourcePermissions,
});

/** Identity, role, and permissions of a migration-source plugin. */
export interface SourceManifest extends Schema.Schema.Type<typeof SourceManifest> {}

/** The source server. */
export interface SourceServer {
  /** The server's own identifier, stable across restarts and URL changes. */
  readonly serverId: string;
  readonly name: string;
  readonly version: string;
}

/** A person with an account on the source server. */
export interface SourceUser {
  readonly userId: string;
  readonly name: string;
  readonly email: string | null;
  readonly isAdmin: boolean;
  /** `plays`: only the server's play history is readable for this user. */
  readonly history: "full" | "plays";
}

/** Which source users can see a library: all of them, the listed ones, or unknown. */
export type SourceLibraryAccess =
  | { readonly kind: "everyone" }
  | { readonly kind: "users"; readonly userIds: ReadonlyArray<string> }
  | { readonly kind: "unknown" };

/** A library and its folders, as the source reports them. */
export interface SourceLibrary {
  readonly libraryId: string;
  readonly name: string;
  readonly kind: "movies" | "shows" | "mixed" | "other";
  readonly paths: ReadonlyArray<string>;
  /** Who could see it on the source; the import shares an added library the same way. */
  readonly access: SourceLibraryAccess;
}

/** Provider identifiers the source knows for an item. */
export interface ProviderIds {
  readonly tmdb: string | null;
  readonly imdb: string | null;
  readonly tvdb: string | null;
}

/** A movie, a show, or an episode. */
export interface SourceItem {
  readonly itemId: string;
  readonly kind: "movie" | "series" | "episode";
  readonly name: string;
  readonly libraryId: string;
  /** The item's files (episodes and movies) or folder (shows); several for multi-version movies. */
  readonly paths: ReadonlyArray<string>;
  /** Runtime from an item listing when the marker endpoint does not repeat it. */
  readonly durationMs?: number;
  readonly ids: ProviderIds;
  /** The episode's show. */
  readonly seriesId: string | null;
  readonly seasonNumber: number | null;
  readonly episodeNumber: number | null;
  /** Metadata an admin locked or customised on the source; empty when none. */
  readonly overrides: MetadataOverrides;
}

/** One user's state for one item. Only items with something to import are listed. */
export interface SourceItemState {
  readonly itemId: string;
  readonly played: boolean;
  readonly positionMs: number;
  readonly playCount: number;
  /** Milliseconds since the epoch; null when the source does not say. */
  readonly lastPlayedAt: number | null;
  readonly favorite: boolean;
}

/** A collection (Jellyfin box set, Plex collection) and its members' item IDs, in order. */
export interface SourceCollection {
  readonly collectionId: string;
  readonly name: string;
  readonly sortName: string | null;
  readonly itemIds: ReadonlyArray<string>;
}

/** The source server cannot be reached: wrong URL, server down, timeout, or TLS failure. */
export class SourceUnreachable extends Schema.TaggedError<
  SourceUnreachable,
  { readonly brand: unique symbol }
>()("SourceUnreachable", {
  source: Schema.Literals(["jellyfin", "plex"]),
  operation: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Source unreachable: ${this.source} ${this.operation} (${this.detail})`;
  }
}

/** The source refused the credentials. */
export class SourceAuthFailed extends Schema.TaggedError<
  SourceAuthFailed,
  { readonly brand: unique symbol }
>()("SourceAuthFailed", {
  source: Schema.Literals(["jellyfin", "plex"]),
}) {
  override get message(): string {
    return `Source sign-in failed: ${this.source} refused the token or password`;
  }
}

/** The credentials work but are not an administrator's. */
export class SourceNotAdmin extends Schema.TaggedError<
  SourceNotAdmin,
  { readonly brand: unique symbol }
>()("SourceNotAdmin", {
  source: Schema.Literals(["jellyfin", "plex"]),
}) {
  override get message(): string {
    return `Source access too narrow: ${this.source} needs an administrator's credentials to read every user`;
  }
}

/** The source is older than the plugin supports. */
export class SourceVersionUnsupported extends Schema.TaggedError<
  SourceVersionUnsupported,
  { readonly brand: unique symbol }
>()("SourceVersionUnsupported", {
  source: Schema.Literals(["jellyfin", "plex"]),
  version: Schema.String,
  minimum: Schema.String,
}) {
  override get message(): string {
    return `Source version unsupported: ${this.source} ${this.version} is older than ${this.minimum}`;
  }
}

/** The source answered, but not as expected: another kind of server, or a changed API. */
export class SourceUnexpectedResponse extends Schema.TaggedError<
  SourceUnexpectedResponse,
  { readonly brand: unique symbol }
>()("SourceUnexpectedResponse", {
  source: Schema.Literals(["jellyfin", "plex"]),
  operation: Schema.String,
  status: Schema.NullOr(Schema.Int),
  /** What went wrong, without URLs or headers (they may carry the token). */
  detail: Schema.String,
}) {
  override get message(): string {
    return `Source answered unexpectedly: ${this.source} ${this.operation} (status ${String(this.status)}): ${this.detail}`;
  }
}

/** The plugin tried a request its manifest does not allow. */
export class SourceRequestDenied extends Schema.TaggedError<
  SourceRequestDenied,
  { readonly brand: unique symbol }
>()("SourceRequestDenied", { plugin: Schema.String, method: Schema.String, host: Schema.String }) {
  override get message(): string {
    return `Source request denied: ${this.plugin} may not ${this.method} ${this.host}`;
  }
}

/** Every failure reading a source. */
export type SourceError =
  | SourceUnreachable
  | SourceAuthFailed
  | SourceNotAdmin
  | SourceVersionUnsupported
  | SourceUnexpectedResponse
  | SourceRequestDenied;

/** The reason the "Couldn't connect" screen shows for a source failure. */
export const failureReasonOf: (error: SourceError) => SourceFailureReason =
  Match.type<SourceError>().pipe(
    Match.tagsExhaustive({
      SourceUnreachable: () => "unreachable" as const,
      SourceAuthFailed: () => "auth_failed" as const,
      SourceNotAdmin: () => "not_admin" as const,
      SourceVersionUnsupported: () => "version_unsupported" as const,
      SourceUnexpectedResponse: () => "unexpected_response" as const,
      SourceRequestDenied: () => "unexpected_response" as const,
    }),
  );

/** One unambiguous path match. Only this scan of the local file can receive its markers. */
export interface SegmentTarget {
  readonly itemId: string;
  readonly sourcePath: string;
  readonly file: Omit<SegmentImport, "segments">;
}

/** A signed-in, read-only view of a source server. */
export interface SourceSession {
  readonly manifest: SourceManifest;
  readonly server: SourceServer;
  readonly users: ReadonlyArray<SourceUser>;
  readonly libraries: ReadonlyArray<SourceLibrary>;
  /** Movies, shows, and episodes of every movie, show, and mixed library. Read once and kept. */
  readonly items: Effect.Effect<ReadonlyArray<SourceItem>, SourceError>;
  /** Best-effort marker reads by item ID, in batches of up to 32 during the import only. */
  readonly segments: (
    targets: ReadonlyArray<SegmentTarget>,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<MediaSegment>>>;
  /** One user's watched marks, positions, play counts, and favorites. */
  readonly userStates: (
    user: SourceUser,
  ) => Effect.Effect<ReadonlyArray<SourceItemState>, SourceError>;
  readonly collections: Effect.Effect<ReadonlyArray<SourceCollection>, SourceError>;
}

/** Where a plugin connects. */
export interface SourceTarget {
  /** Base URL without a trailing slash. */
  readonly url: string;
  readonly credentials: MigrationCredentials;
  /** Internal origins (such as `CONVEX_URL`) this connection may not target. */
  readonly blockedOrigins?: ReadonlyArray<string> | undefined;
}

/** A migration-source plugin. */
export interface MigrationSourcePlugin {
  readonly source: MigrationSource;
  /** Checks the server, signs in, and reads its users and libraries. */
  readonly open: (target: SourceTarget) => Effect.Effect<SourceSession, SourceError, Scope.Scope>;
}

/** A resolved IP address and family for a migration-source host. */
interface HostAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** Resolves every IP address of `hostname`. */
type HostLookup = (hostname: string) => Promise<ReadonlyArray<HostAddress>>;

const defaultHostLookup: HostLookup = async (hostname) => {
  const records = await lookup(hostname, { all: true });

  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
};

/** DNS lookup used to validate migration-source hostnames and outbound connections. */
export const SourceHostLookup = Context.Reference<HostLookup>(
  "@lar-media/server/SourceHostLookup",
  { defaultValue: () => defaultHostLookup },
);

const DEFAULT_CONVEX_PORTS: ReadonlySet<number> = new Set([3210, 3211]);

const BLOCKED_METADATA_HOSTS: ReadonlyArray<string> = ["metadata.google.internal", "metadata.goog"];

const unwrapHostname = (hostname: string): string => {
  const unbracketed =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

  const withoutZone = unbracketed.split("%")[0] ?? unbracketed;

  return withoutZone.toLowerCase().replace(/\.+$/u, "");
};

const parseIpv4 = (host: string): readonly [number, number, number, number] | null => {
  const parts = host.split(".");

  if (parts.length !== 4) return null;

  const octets: Array<number> = [];

  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const value = Number(part);

    if (value > 255) return null;
    octets.push(value);
  }

  const [a, b, c, d] = octets;

  return a === undefined || b === undefined || c === undefined || d === undefined
    ? null
    : [a, b, c, d];
};

const parseIpv6Groups = (segment: string, allowIpv4Tail: boolean): ReadonlyArray<number> | null => {
  if (segment === "") return [];
  const parts = segment.split(":");
  const groups: Array<number> = [];

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];

    if (part === undefined || part === "") return null;

    if (allowIpv4Tail && index === parts.length - 1 && part.includes(".")) {
      const ipv4 = parseIpv4(part);

      if (ipv4 === null) return null;
      groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      continue;
    }

    if (!/^[0-9a-f]{1,4}$/iu.test(part)) return null;
    groups.push(Number.parseInt(part, 16));
  }

  return groups;
};

const parseIpv6 = (host: string): ReadonlyArray<number> | null => {
  if (!host.includes(":")) return null;

  const halves = host.split("::");

  if (halves.length > 2) return null;

  const left = parseIpv6Groups(halves[0] ?? "", halves.length === 1);

  if (left === null) return null;

  if (halves.length === 1) return left.length === 8 ? left : null;

  const right = parseIpv6Groups(halves[1] ?? "", true);

  if (right === null) return null;

  const missing = 8 - left.length - right.length;

  if (missing < 1) return null;

  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
};

const ipv4MappedOf = (
  words: ReadonlyArray<number>,
): readonly [number, number, number, number] | null => {
  if (
    words.length === 8 &&
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff &&
    words[6] !== undefined &&
    words[7] !== undefined
  ) {
    return [(words[6] >> 8) & 0xff, words[6] & 0xff, (words[7] >> 8) & 0xff, words[7] & 0xff];
  }

  return null;
};

const canonicalIpv4 = (octets: readonly [number, number, number, number]): string =>
  `${String(octets[0])}.${String(octets[1])}.${String(octets[2])}.${String(octets[3])}`;

const canonicalIpv6 = (words: ReadonlyArray<number>): string =>
  words.map((word) => word.toString(16).padStart(4, "0")).join(":");

const parseCanonicalIp = (raw: string): string | null => {
  const host = unwrapHostname(raw);
  const ipv4 = parseIpv4(host);

  if (ipv4 !== null) return canonicalIpv4(ipv4);

  const ipv6 = parseIpv6(host);

  if (ipv6 === null) return null;

  const mapped = ipv4MappedOf(ipv6);

  return mapped === null ? canonicalIpv6(ipv6) : canonicalIpv4(mapped);
};

const canonicalHost = (raw: string): string => parseCanonicalIp(raw) ?? unwrapHostname(raw);

const isIpAddress = (raw: string): boolean => {
  const host = unwrapHostname(raw);

  return parseCanonicalIp(host) !== null || isIP(host) !== 0;
};

const isLinkLocalIpv4 = (octets: readonly [number, number, number, number]): boolean =>
  octets[0] === 169 && octets[1] === 254;

const isLoopbackIpv4 = (octets: readonly [number, number, number, number]): boolean =>
  octets[0] === 127 || (octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0);

const isBlockedMetadataIp = (raw: string): boolean => {
  const host = canonicalHost(raw);
  const ipv4 = parseIpv4(host);

  if (ipv4 !== null) return isLinkLocalIpv4(ipv4);

  const ipv6 = parseIpv6(host);

  if (ipv6 === null) return false;

  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = ipv6;

  if (first !== undefined && (first & 0xffc0) === 0xfe80) return true;

  return (
    first === 0xfd00 &&
    second === 0x0ec2 &&
    third === 0 &&
    fourth === 0 &&
    fifth === 0 &&
    sixth === 0 &&
    seventh === 0 &&
    eighth === 0x0254
  );
};

const isLoopbackHost = (raw: string): boolean => {
  const host = canonicalHost(raw);

  if (host === "localhost" || host.endsWith(".localhost")) return true;

  const ipv4 = parseIpv4(host);

  if (ipv4 !== null) return isLoopbackIpv4(ipv4);

  const ipv6 = parseIpv6(host);

  if (ipv6 === null) return false;

  const leadingZero =
    ipv6[0] === 0 &&
    ipv6[1] === 0 &&
    ipv6[2] === 0 &&
    ipv6[3] === 0 &&
    ipv6[4] === 0 &&
    ipv6[5] === 0 &&
    ipv6[6] === 0;

  return leadingZero && (ipv6[7] === 1 || ipv6[7] === 0);
};

const isBlockedMetadataHostname = (host: string): boolean =>
  BLOCKED_METADATA_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));

const effectivePort = (url: URL): number =>
  url.port !== "" ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

const configuredConvexUrls = (extra: ReadonlyArray<string>): ReadonlyArray<URL> => {
  const candidates = [...extra, process.env["CONVEX_URL"], process.env["CONVEX_SITE_URL"]];

  return candidates.flatMap((candidate) => {
    if (candidate === undefined || candidate.trim() === "") return [];
    const parsed = URL.parse(candidate);

    return parsed === null ? [] : [parsed];
  });
};

const isBlockedConvexTarget = (
  target: URL,
  resolvedIps: ReadonlyArray<string>,
  extraBlockedOrigins: ReadonlyArray<string>,
): boolean => {
  const port = effectivePort(target);
  const host = canonicalHost(target.hostname);
  const canonicalIps = resolvedIps.map(canonicalHost);

  const targetIsLoopback = isLoopbackHost(host) || canonicalIps.some(isLoopbackHost);

  if (targetIsLoopback && DEFAULT_CONVEX_PORTS.has(port)) return true;

  for (const convex of configuredConvexUrls(extraBlockedOrigins)) {
    if (port !== effectivePort(convex)) continue;
    const convexHost = canonicalHost(convex.hostname);

    if (host === convexHost) return true;

    if (isLoopbackHost(convexHost) && targetIsLoopback) return true;

    if (canonicalIps.includes(convexHost)) return true;
  }

  return false;
};

/** Checks configured Convex origins and their DNS aliases against the addresses a socket may use. */
export const isBlockedConvexTargetResolved = async (
  target: URL,
  resolvedIps: ReadonlyArray<string>,
  extraBlockedOrigins: ReadonlyArray<string>,
  resolveHost: (host: string) => Promise<ReadonlyArray<Pick<HostAddress, "address">>>,
): Promise<boolean> => {
  if (isBlockedConvexTarget(target, resolvedIps, extraBlockedOrigins)) return true;

  const port = effectivePort(target);
  const unwrappedTarget = unwrapHostname(target.hostname);
  const host = canonicalHost(target.hostname);
  const targetAddressSet = new Set(resolvedIps.map(canonicalHost));

  if (isIpAddress(unwrappedTarget)) targetAddressSet.add(host);

  const targetIsLoopback =
    isLoopbackHost(host) || [...targetAddressSet].some((address) => isLoopbackHost(address));

  const convexHostnames = configuredConvexUrls(extraBlockedOrigins).flatMap((convex) => {
    if (port !== effectivePort(convex)) return [];
    const convexHostname = unwrapHostname(convex.hostname);

    return isIpAddress(convexHostname) || isLoopbackHost(convexHostname) ? [] : [convexHostname];
  });

  if (convexHostnames.length === 0) return false;

  const resolvedLists = await Promise.all(
    convexHostnames.map(async (convexHostname): Promise<ReadonlyArray<string> | null> => {
      try {
        const records = await resolveHost(convexHostname);

        return records.length === 0 ? null : records.map((record) => canonicalHost(record.address));
      } catch {
        return null;
      }
    }),
  );

  for (const convexIps of resolvedLists) {
    if (convexIps === null) return true;

    if (targetIsLoopback && convexIps.some(isLoopbackHost)) return true;

    if (convexIps.some((ip) => targetAddressSet.has(ip))) return true;
  }

  return false;
};

const isBlockedTargetSync = (target: URL, extraBlockedOrigins: ReadonlyArray<string>): boolean => {
  if (target.protocol !== "http:" && target.protocol !== "https:") return true;

  const host = unwrapHostname(target.hostname);

  if (isBlockedMetadataHostname(host)) return true;

  if (isIpAddress(host)) {
    return isBlockedMetadataIp(host) || isBlockedConvexTarget(target, [host], extraBlockedOrigins);
  }

  return isBlockedConvexTarget(target, [], extraBlockedOrigins);
};

const notFoundError = (hostname: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });

const resolveForConnect = async (
  source: MigrationSource,
  targetUrl: URL,
  blockedOrigins: ReadonlyArray<string>,
  resolveHost: HostLookup,
  hostname: string,
  requestedFamily: 0 | 4 | 6,
): Promise<ReadonlyArray<HostAddress>> => {
  const hostLabel = targetUrl.host.toLowerCase();
  const unwrapped = unwrapHostname(hostname);

  if (
    isBlockedMetadataHostname(unwrapped) ||
    (isIpAddress(unwrapped) &&
      (isBlockedMetadataIp(unwrapped) ||
        (await isBlockedConvexTargetResolved(targetUrl, [unwrapped], blockedOrigins, resolveHost))))
  ) {
    throw new SourceRequestDenied({ plugin: source, method: "CONNECT", host: hostLabel });
  }

  const records = await resolveHost(unwrapped);

  if (records.length === 0) throw notFoundError(hostname);

  const addresses = records.map((record) => record.address);

  if (
    addresses.some((ip) => isBlockedMetadataIp(ip)) ||
    (await isBlockedConvexTargetResolved(targetUrl, addresses, blockedOrigins, resolveHost))
  ) {
    throw new SourceRequestDenied({ plugin: source, method: "CONNECT", host: hostLabel });
  }

  const matching =
    requestedFamily === 0 ? records : records.filter((record) => record.family === requestedFamily);

  if (matching.length === 0) throw notFoundError(hostname);

  return matching;
};

/**
 * Builds a Node `net` lookup callback that validates every resolved IP against cloud-metadata and
 * Convex origin rules at socket connect time, preventing DNS rebinding between preflight and connect.
 */
export const createGuardedLookup = (
  source: MigrationSource,
  targetUrl: URL,
  blockedOrigins: ReadonlyArray<string>,
  resolveHost: HostLookup,
): LookupFunction => {
  return (hostname, options, done) => {
    const requestedFamily = options.family === 4 || options.family === 6 ? options.family : 0;

    const run = async (): Promise<void> => {
      try {
        const matching = await resolveForConnect(
          source,
          targetUrl,
          blockedOrigins,
          resolveHost,
          hostname,
          requestedFamily,
        );

        if (options.all === true) {
          done(
            null,
            matching.map((record) => ({ address: record.address, family: record.family })),
          );

          return;
        }

        const first = matching[0];

        if (first === undefined) {
          done(notFoundError(hostname), "");

          return;
        }

        done(null, first.address, first.family);
      } catch (cause: unknown) {
        const error: NodeJS.ErrnoException =
          cause instanceof Error ? cause : new Error(String(cause));

        done(error, "");
      }
    };

    void run();
  };
};

/**
 * Checks that `rawUrl` is an HTTP(S) target outside cloud-metadata endpoints (`169.254.0.0/16`,
 * `fe80::/10`, `fd00:ec2::254`, `metadata.google.internal`, `metadata.goog`) and Lar's own
 * Convex backend (`CONVEX_URL`, `CONVEX_SITE_URL`, and loopback `:3210`/`:3211`) before any
 * outbound request is sent. Non-IP hostnames fail closed with `SourceUnreachable` when DNS
 * resolution fails. Ordinary LAN addresses and loopback ports stay allowed for self-hosted
 * migrations.
 */
export const validateSourceUrl = (
  source: MigrationSource,
  rawUrl: string,
  blockedOrigins: ReadonlyArray<string> = [],
): Effect.Effect<URL, SourceRequestDenied | SourceUnreachable> =>
  Effect.gen(function* () {
    const parsed = URL.parse(rawUrl);

    if (parsed === null) {
      return yield* new SourceRequestDenied({ plugin: source, method: "CONNECT", host: rawUrl });
    }

    const hostLabel = parsed.host.toLowerCase();

    if (isBlockedTargetSync(parsed, blockedOrigins)) {
      return yield* new SourceRequestDenied({ plugin: source, method: "CONNECT", host: hostLabel });
    }

    const hostname = unwrapHostname(parsed.hostname);
    const resolveHost = yield* SourceHostLookup;

    if (isIpAddress(hostname)) {
      const blockedConvex = yield* Effect.promise(() =>
        isBlockedConvexTargetResolved(parsed, [hostname], blockedOrigins, resolveHost),
      );

      if (blockedConvex) {
        return yield* new SourceRequestDenied({
          plugin: source,
          method: "CONNECT",
          host: hostLabel,
        });
      }
    } else {
      const resolved = yield* Effect.tryPromise({
        try: () => resolveHost(hostname),
        catch: () =>
          new SourceUnreachable({
            source,
            operation: "connect",
            detail: "dns lookup failed",
          }),
      });

      if (resolved.length === 0) {
        return yield* new SourceUnreachable({
          source,
          operation: "connect",
          detail: "dns lookup returned no addresses",
        });
      }

      const addresses = resolved.map((record) => record.address);

      const blockedConvex = yield* Effect.promise(() =>
        isBlockedConvexTargetResolved(parsed, addresses, blockedOrigins, resolveHost),
      );

      if (addresses.some((ip) => isBlockedMetadataIp(ip)) || blockedConvex) {
        return yield* new SourceRequestDenied({
          plugin: source,
          method: "CONNECT",
          host: hostLabel,
        });
      }
    }

    return parsed;
  });

/**
 * Wraps `client` so a request to a host outside the manifest, a blocked metadata or Convex
 * target, or a method or POST path the manifest does not allow fails with `SourceRequestDenied`
 * before any bytes leave the process.
 */
export const guardSourceRequests = (
  manifest: SourceManifest,
  client: HttpClient.HttpClient,
  blockedOrigins: ReadonlyArray<string> = [],
): HttpClient.HttpClient.With<HttpClientError.HttpClientError | SourceRequestDenied> => {
  const hosts = new Set(manifest.permissions.hosts.map((host) => host.toLowerCase()));
  const methods: ReadonlySet<string> = new Set(manifest.permissions.methods);
  const postPaths = new Set(manifest.permissions.postPaths);

  return HttpClient.mapRequestEffect(client, (request) =>
    Effect.gen(function* () {
      const url = URL.parse(request.url);

      if (url === null) {
        return yield* new SourceRequestDenied({
          plugin: manifest.id,
          method: request.method,
          host: request.url,
        });
      }

      const host = url.host.toLowerCase();

      const allowed =
        !isBlockedTargetSync(url, blockedOrigins) &&
        hosts.has(host) &&
        methods.has(request.method) &&
        (request.method !== "POST" || postPaths.has(url.pathname));

      if (!allowed) {
        return yield* new SourceRequestDenied({
          plugin: manifest.id,
          method: request.method,
          host,
        });
      }

      const hostname = unwrapHostname(url.hostname);

      if (isIpAddress(hostname)) {
        const resolveHost = yield* SourceHostLookup;

        const blockedConvex = yield* Effect.promise(() =>
          isBlockedConvexTargetResolved(url, [hostname], blockedOrigins, resolveHost),
        );

        if (blockedConvex) {
          return yield* new SourceRequestDenied({
            plugin: manifest.id,
            method: request.method,
            host,
          });
        }
      }

      return request;
    }),
  );
};
