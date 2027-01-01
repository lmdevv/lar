import { isAbsolute, resolve } from "node:path";

import { doorHostOf, guestOrigin } from "@lar-media/contracts/guest-address";
import { Install } from "@lar-media/contracts/release";
import { DEFAULT_TRICKPLAY_INTERVAL_SECONDS } from "@lar-media/contracts/trickplay";
import {
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  type LogLevel,
  Option,
  Redacted,
  Schema,
  SchemaTransformation,
} from "effect";

import { MIN_LOG_BYTES } from "./logging/log-files.ts";

type HardwareAccelerationMode = "auto" | "qsv" | "vaapi" | "nvenc" | "none";

const CudaDevice = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      (/^(?:0|[1-9]\d*)$/u.test(value) && Number(value) <= 2_147_483_647) ||
      /^GPU-[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/u.test(value),
    { title: "a CUDA device index or full GPU UUID" },
  ),
);

type LibraryWatchMode = "auto" | "events" | "poll";

interface TrickplaySettings {
  readonly enabled: boolean;
  readonly interval: Duration.Duration;
  readonly concurrency: number;
}

interface LogSettings {
  readonly level: LogLevel.LogLevel;
  readonly directory: string;
  readonly retention: Duration.Duration;
  readonly maxBytes: number;
}

const HttpUrl = Schema.String.check(
  Schema.makeFilter(
    (value) => {
      const parsed = URL.parse(value);

      return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:");
    },
    { title: "an http or https URL" },
  ),
);

/**
 * The guest address, `LAR_GUEST_URL` (ADR 0007): an http or https origin, read as `guestOrigin`
 * writes it, so `https://Media.example.net/` reads as `https://media.example.net`.
 */
export const GuestUrl = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.makeFilter((text: string) => guestOrigin(text) === text, {
        title: "an http or https origin, with no path, query, fragment, or credentials",
      }),
    ).pipe(Schema.brand("GuestUrl")),
    SchemaTransformation.transform({
      decode: (text: string) => guestOrigin(text) ?? text,
      encode: (url: string) => url,
    }),
  ),
);

/** The guest address as an origin. */
export type GuestUrl = typeof GuestUrl.Type;

/**
 * `GuestUrl` on a host other than the household's (`household`, `LAR_BASE_URL`), as `doorHostOf`
 * compares them, case, port, and DNS's root dot aside. The guest address is a door of its own, told
 * apart by its host alone, so one on the household's host would leave the household's door serving
 * as the guest door; the service refuses to start with one instead.
 */
const guestUrlBeside = (household: URL) =>
  GuestUrl.check(
    Schema.makeFilter((url: string) =>
      doorHostOf(new URL(url).host) === doorHostOf(household.host)
        ? `names the household's host (${household.hostname}, from LAR_BASE_URL); set LAR_GUEST_URL to an address on a host of its own, or leave it unset`
        : true,
    ),
  );

/** Typed media service settings. */
export interface Interface {
  readonly port: number;
  /** Address the HTTP server listens on; all interfaces when unset. */
  readonly host: Option.Option<string>;
  /** Origin and path prefix clients use to reach this service, without a trailing slash. */
  readonly mediaBaseUrl: string;
  /**
   * The public address guest links open at (`LAR_GUEST_URL`), or none when the install has
   * none. A request that names its host comes in at the guest door (`http/doors.ts`).
   */
  readonly guestUrl: Option.Option<GuestUrl>;
  /** Absolute, approved library mounts. Scans and playback never leave them. */
  readonly libraryRoots: ReadonlyArray<string>;
  /** Absolute folder for service state, such as the metadata and keyframe caches. */
  readonly dataDir: string;
  /** Absolute folder for disposable HLS output. Each stream session owns a subfolder. */
  readonly transcodeDir: string;
  /** Absolute folder for nightly backups. */
  readonly backupDir: string;
  /** Archives older than this are pruned after a new backup succeeds. */
  readonly backupRetention: Duration.Duration;
  /** Admin key of the core's self-hosted Convex deployment, for `convex export` and `convex import`. */
  readonly convexAdminKey: Option.Option<Redacted.Redacted>;
  /** The deployed `packages/platform` folder, whose Convex CLI backs up and restores the core. */
  readonly convexBackendDir: Option.Option<string>;
  /**
   * TMDB API key or read access token: `TMDB_API_KEY`, else the built-in key. None with `TMDB=off`,
   * which makes the TMDB plugin report itself unavailable.
   */
  readonly tmdbApiKey: Option.Option<Redacted.Redacted>;
  /** OpenSubtitles application key or the built-in default. None with `OPENSUBTITLES=off`. */
  readonly openSubtitlesKey: Option.Option<Redacted.Redacted>;
  /** OMDb API key for IMDb, Rotten Tomatoes, and Metacritic scores. Without it titles keep TMDB's. */
  readonly omdbApiKey: Option.Option<Redacted.Redacted>;
  /** OTLP/HTTP collector base URL. Telemetry export is off without it. */
  readonly otlpEndpoint: Option.Option<string>;
  /**
   * Where music looks lyrics up (`LRCLIB_URL`), without a trailing slash: LRCLIB itself unless
   * pointed at a stand-in.
   */
  readonly lrclibUrl: string;
  /**
   * Base URL of an OpenAI/Whisper-compatible word-timestamp server (`ALIGNMENT_URL`), without a
   * trailing slash. Word-level forced alignment is disabled when unset.
   */
  readonly alignmentUrl: Option.Option<string>;
  /** Optional bearer token for the word-timestamp alignment server (`ALIGNMENT_API_KEY`). */
  readonly alignmentApiKey: Option.Option<Redacted.Redacted>;
  /** Optional model identifier passed to the alignment server (`ALIGNMENT_MODEL`). */
  readonly alignmentModel: Option.Option<string>;
  /**
   * Whether the server asks GitHub once a day for Lar's newest release (`LAR_UPDATE_CHECK`, on
   * unless off). Admins can turn the check off as well.
   */
  readonly updateCheck: boolean;
  /** How Lar was installed (`LAR_INSTALL`, which the image and the NixOS module set). */
  readonly install: Install;
  readonly logs: LogSettings;
  /** The core's Convex URL. Without it the service runs standalone, with no accounts. */
  readonly convexUrl: Option.Option<string>;
  /** The core's Convex URL as browsers reach it, for the web clients. */
  readonly convexPublicUrl: Option.Option<string>;
  /** The key the core issued the media service, its service principal (ADR 0010). */
  readonly mediaServiceApiKey: Option.Option<Redacted.Redacted>;
  /**
   * The core's ticket key ring, the same value as the core deployment's `LAR_TICKET_KEYS`, which
   * the byte routes admit tickets with (ADR 0011). Required with `CONVEX_URL`.
   */
  readonly mediaTicketKeys: Option.Option<Redacted.Redacted>;
  /** Folder holding the built web app, served with a single-page-app fallback. */
  readonly webDistDir: Option.Option<string>;
  /** Upper bound on simultaneous video transcodes (hardware and software). */
  readonly maxConcurrentTranscodes: number;
  /** Upper bound on simultaneous HLS streams that copy the video (remux and audio-only). */
  readonly maxConcurrentRemuxes: number;
  readonly hardwareAcceleration: HardwareAccelerationMode;
  /** DRM render node used for Intel Quick Sync. */
  readonly qsvDevice: string;
  /** DRM render node used for VA-API. */
  readonly vaapiDevice: string;
  /** CUDA ordinal in PCI bus order, or one GPU UUID as printed by nvidia-smi. */
  readonly cudaDevice: string;
  /**
   * A stream's encoder stops, freeing its slot and segments, after this long with no requests and
   * no playing progress. The stream stays, and its next request restarts the encoder.
   */
  readonly streamIdleTimeout: Duration.Duration;
  /**
   * How far a stream's ffmpeg may run ahead of the furthest segment its player asked for before it
   * pauses; it continues once the player is within half of this.
   */
  readonly streamBufferAhead: Duration.Duration;
  /** Free space `TRANSCODE_DIR` must keep before a new HLS session starts. */
  readonly minFreeTranscodeBytes: number;
  /** Interval of the authoritative library reconciliation that backs up file watching. */
  readonly reconcileInterval: Duration.Duration;
  readonly trickplay: TrickplaySettings;
  readonly libraryWatch: LibraryWatchMode;
  /** How often polled library folders are checked for changes. */
  readonly libraryPollInterval: Duration.Duration;
  /** Longest an ffprobe probe of one file may run. */
  readonly probeTimeout: Duration.Duration;
  /**
   * Longest a tool run that reads a whole file may take: a keyframe scan, or extracting an
   * embedded subtitle track. Every other ffprobe and ffmpeg run to completion gets `probeTimeout`.
   */
  readonly fileScanTimeout: Duration.Duration;
  /**
   * Size the caches under `DATA_DIR` (provider responses, indexes, subtitles, artwork, music's
   * cached transcodes) are pruned to.
   */
  readonly cacheMaxBytes: number;
  readonly ffmpegPath: string;
  readonly ffprobePath: string;
}

/** The media service configuration. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/MediaConfig",
) {}

const MEBIBYTE = 1024 * 1024;

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const LOG_LEVELS = {
  trace: "Trace",
  debug: "Debug",
  info: "Info",
  warn: "Warn",
  error: "Error",
} as const satisfies Record<string, LogLevel.LogLevel>;

const LogMaxMb = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_LOG_BYTES / MEBIBYTE, maximum: 1_048_576 }),
);

const TrickplayIntervalSeconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }));

/**
 * Jellyfin's published TMDB v3 key: the `ApiKey` constant in its
 * `MediaBrowser.Providers/Plugins/Tmdb/TmdbUtils.cs`.
 */
const BUILT_IN_TMDB_API_KEY = Redacted.make("4219e299c89411838049ab0dab19ebd5");

const BUILT_IN_OPENSUBTITLES_API_KEY = Redacted.make("gUCLWGoAg2PmyseoTM0INFFVPcDCeDlT");

const absolute = (path: string): string => (isAbsolute(path) ? path : resolve(path));

const withoutTrailingSlash = (url: URL): string =>
  `${url.origin}${url.pathname.replace(/\/+$/, "")}`;

/** Reads the configuration from the active `ConfigProvider` (environment variables by default). */
export const layer: Layer.Layer<Service, Config.ConfigError> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const port = yield* Config.Port("PORT").pipe(Config.withDefault(4300));
    const host = yield* Config.option(Config.NonEmptyString("HOST"));
    const mediaBaseUrl = yield* Config.URL("LAR_BASE_URL");
    const guestUrlHere = guestUrlBeside(mediaBaseUrl);
    const guestUrl = yield* Config.option(Config.schema(guestUrlHere, "LAR_GUEST_URL"));

    const libraryRoots = yield* Config.Array(Schema.NonEmptyString, "LIBRARY_ROOTS").pipe(
      Config.withDefault([]),
    );

    const dataDir = yield* Config.NonEmptyString("DATA_DIR");
    const transcodeDir = yield* Config.NonEmptyString("TRANSCODE_DIR");

    const backupDir = yield* Config.NonEmptyString("BACKUP_DIR").pipe(
      Config.withDefault("/data/backups"),
    );

    const backupRetentionDays = yield* Config.schema(PositiveInt, "BACKUP_RETENTION_DAYS").pipe(
      Config.withDefault(14),
    );

    const convexAdminKey = yield* Config.option(Config.Redacted("CONVEX_SELF_HOSTED_ADMIN_KEY"));
    const convexBackendDir = yield* Config.option(Config.NonEmptyString("CONVEX_BACKEND_DIR"));

    const subtitles = yield* Config.Literals(["on", "off"], "OPENSUBTITLES").pipe(
      Config.withDefault("on"),
    );

    const subtitleKey = Option.filter(
      yield* Config.option(Config.Redacted("OPENSUBTITLES_API_KEY")),
      (key) => Redacted.value(key).trim() !== "",
    );

    const tmdb = yield* Config.Literals(["on", "off"], "TMDB").pipe(Config.withDefault("on"));
    const tmdbApiKey = yield* Config.option(Config.Redacted("TMDB_API_KEY"));
    const omdbApiKey = yield* Config.option(Config.Redacted("OMDB_API_KEY"));
    const otlpEndpoint = yield* Config.option(Config.URL("OTEL_EXPORTER_OTLP_ENDPOINT"));

    const lrclibUrl = yield* Config.URL("LRCLIB_URL").pipe(
      Config.withDefault(new URL("https://lrclib.net")),
    );

    const alignmentUrl = yield* Config.option(Config.schema(HttpUrl, "ALIGNMENT_URL"));

    const alignmentApiKey = Option.filter(
      yield* Config.option(Config.Redacted("ALIGNMENT_API_KEY")),
      (key) => Redacted.value(key).trim() !== "",
    );

    const alignmentModel = Option.filter(
      yield* Config.option(Config.NonEmptyString("ALIGNMENT_MODEL")),
      (model) => model.trim() !== "",
    );

    const updateCheck = yield* Config.Boolean("LAR_UPDATE_CHECK").pipe(Config.withDefault(true));

    const install = yield* Config.schema(Install, "LAR_INSTALL").pipe(
      Config.withDefault("other" as const),
    );

    const logLevel = yield* Config.Literals(
      ["trace", "debug", "info", "warn", "error"],
      "LOG_LEVEL",
    ).pipe(Config.withDefault("info"));

    const logRetentionDays = yield* Config.schema(PositiveInt, "LOG_RETENTION_DAYS").pipe(
      Config.withDefault(14),
    );

    const logMaxMb = yield* Config.schema(LogMaxMb, "LOG_MAX_MB").pipe(Config.withDefault(512));
    const convexUrl = yield* Config.option(Config.URL("CONVEX_URL"));
    const convexPublicUrl = yield* Config.option(Config.URL("CONVEX_PUBLIC_URL"));
    const mediaServiceApiKey = yield* Config.option(Config.Redacted("LAR_SERVICE_API_KEY"));
    const mediaTicketKeys = yield* Config.option(Config.Redacted("LAR_TICKET_KEYS"));
    const webDistDir = yield* Config.option(Config.NonEmptyString("WEB_DIST_DIR"));

    const maxConcurrentTranscodes = yield* Config.schema(
      PositiveInt,
      "MAX_CONCURRENT_TRANSCODES",
    ).pipe(Config.withDefault(3));

    const maxConcurrentRemuxes = yield* Config.schema(PositiveInt, "MAX_CONCURRENT_REMUXES").pipe(
      Config.withDefault(10),
    );

    const hardwareAcceleration = yield* Config.Literals(
      ["auto", "qsv", "vaapi", "nvenc", "none"],
      "HARDWARE_ACCELERATION",
    ).pipe(Config.withDefault("auto"));

    const qsvDevice = yield* Config.NonEmptyString("QSV_DEVICE").pipe(
      Config.withDefault("/dev/dri/renderD128"),
    );

    const vaapiDevice = yield* Config.NonEmptyString("VAAPI_DEVICE").pipe(
      Config.withDefault("/dev/dri/renderD128"),
    );

    const cudaDevice = yield* Config.schema(CudaDevice, "CUDA_DEVICE").pipe(
      Config.withDefault("0"),
    );

    const streamIdleSeconds = yield* Config.schema(PositiveInt, "STREAM_IDLE_SECONDS").pipe(
      Config.withDefault(60),
    );

    const streamBufferAheadSeconds = yield* Config.schema(
      PositiveInt,
      "STREAM_BUFFER_AHEAD_SECONDS",
    ).pipe(Config.withDefault(120));

    const minFreeTranscodeMb = yield* Config.schema(PositiveInt, "MIN_FREE_TRANSCODE_MB").pipe(
      Config.withDefault(2048),
    );

    const reconcileMinutes = yield* Config.schema(PositiveInt, "LIBRARY_RECONCILE_MINUTES").pipe(
      Config.withDefault(360),
    );

    const trickplay = yield* Config.Literals(["on", "off"], "TRICKPLAY").pipe(
      Config.withDefault("on"),
    );

    const trickplayIntervalSeconds = yield* Config.schema(
      TrickplayIntervalSeconds,
      "TRICKPLAY_INTERVAL_SECONDS",
    ).pipe(Config.withDefault(DEFAULT_TRICKPLAY_INTERVAL_SECONDS));

    const trickplayConcurrency = yield* Config.schema(PositiveInt, "TRICKPLAY_CONCURRENCY").pipe(
      Config.withDefault(2),
    );

    const libraryWatch = yield* Config.Literals(["auto", "events", "poll"], "LIBRARY_WATCH").pipe(
      Config.withDefault("auto"),
    );

    const libraryPollSeconds = yield* Config.schema(PositiveInt, "LIBRARY_POLL_SECONDS").pipe(
      Config.withDefault(60),
    );

    const probeTimeoutSeconds = yield* Config.schema(PositiveInt, "PROBE_TIMEOUT_SECONDS").pipe(
      Config.withDefault(60),
    );

    const fileScanTimeoutSeconds = yield* Config.schema(
      PositiveInt,
      "FILE_SCAN_TIMEOUT_SECONDS",
    ).pipe(Config.withDefault(900));

    const cacheMaxMb = yield* Config.schema(PositiveInt, "CACHE_MAX_MB").pipe(
      Config.withDefault(2048),
    );

    const ffmpegPath = yield* Config.NonEmptyString("FFMPEG_PATH").pipe(
      Config.withDefault("ffmpeg"),
    );

    const ffprobePath = yield* Config.NonEmptyString("FFPROBE_PATH").pipe(
      Config.withDefault("ffprobe"),
    );

    return Service.of({
      port,
      host,
      mediaBaseUrl: withoutTrailingSlash(mediaBaseUrl),
      guestUrl,
      libraryRoots: libraryRoots.map(absolute),
      dataDir: absolute(dataDir),
      transcodeDir: absolute(transcodeDir),
      backupDir: absolute(backupDir),
      backupRetention: Duration.days(backupRetentionDays),
      convexAdminKey,
      convexBackendDir: Option.map(convexBackendDir, absolute),
      openSubtitlesKey:
        subtitles === "off"
          ? Option.none()
          : Option.orElseSome(subtitleKey, () => BUILT_IN_OPENSUBTITLES_API_KEY),
      tmdbApiKey:
        tmdb === "off" ? Option.none() : Option.orElseSome(tmdbApiKey, () => BUILT_IN_TMDB_API_KEY),
      omdbApiKey,
      otlpEndpoint: Option.map(otlpEndpoint, withoutTrailingSlash),
      lrclibUrl: withoutTrailingSlash(lrclibUrl),
      alignmentUrl: Option.map(alignmentUrl, (url) => withoutTrailingSlash(new URL(url))),
      alignmentApiKey,
      alignmentModel: Option.map(alignmentModel, (model) => model.trim()),
      updateCheck,
      install,
      logs: {
        level: LOG_LEVELS[logLevel],
        directory: resolve(absolute(dataDir), "logs"),
        retention: Duration.days(logRetentionDays),
        maxBytes: logMaxMb * MEBIBYTE,
      },
      convexUrl: Option.map(convexUrl, withoutTrailingSlash),
      convexPublicUrl: Option.map(convexPublicUrl, withoutTrailingSlash),
      mediaServiceApiKey,
      mediaTicketKeys,
      webDistDir: Option.map(webDistDir, absolute),
      maxConcurrentTranscodes,
      maxConcurrentRemuxes,
      hardwareAcceleration,
      qsvDevice,
      vaapiDevice,
      cudaDevice,
      streamIdleTimeout: Duration.seconds(streamIdleSeconds),
      streamBufferAhead: Duration.seconds(streamBufferAheadSeconds),
      minFreeTranscodeBytes: minFreeTranscodeMb * MEBIBYTE,
      reconcileInterval: Duration.minutes(reconcileMinutes),
      trickplay: {
        enabled: trickplay === "on",
        interval: Duration.seconds(trickplayIntervalSeconds),
        concurrency: trickplayConcurrency,
      },
      libraryWatch,
      libraryPollInterval: Duration.seconds(libraryPollSeconds),
      probeTimeout: Duration.seconds(probeTimeoutSeconds),
      fileScanTimeout: Duration.seconds(fileScanTimeoutSeconds),
      cacheMaxBytes: cacheMaxMb * MEBIBYTE,
      ffmpegPath,
      ffprobePath,
    });
  }),
);
