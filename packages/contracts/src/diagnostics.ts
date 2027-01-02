/**
 * Retained service logs and playback diagnostics as data.
 *
 * The media service writes every log line it prints, already redacted, to rotating NDJSON files
 * (`LogRecord`). Admins read them back with the `diagnostics.logs` media command (`LogFilter`), or
 * through `POST /api/logs` (`LogQuery`), which answers with NDJSON, one record per line, and keeps
 * the connection open with `follow`. Players report what
 * they see (stalls, errors, segment loads, recoveries) in batches of `ClientDiagnosticEvent`
 * through `POST /api/playback/diagnostics`, authenticated by their playback token; the service
 * writes them into the same log. Music players report each start of a song the same way, with
 * the ticket of the stream it plays. `PlaybackDiagnostics` is the timeline of one playback session,
 * or of a song's start across its playbacks, that the service assembles from those records. Web apps report their own unexpected errors
 * (`ClientErrorReport`) through `POST /api/client-errors` with the account's Convex auth token, and
 * the iOS apps report their launches, screen opens, and errors in batches of `AppEvent` through
 * `POST /api/app-events` the same way. Music devices report what they decided on their own, Connect
 * requests and Jam following, in batches of `DeviceObservation` through `POST /api/device-events`,
 * also as the signed-in person; the session names the device.
 */
import { Schema } from "effect";

import { MOVIES_ROUTES, MUSIC_ROUTES, TV_MOVIES_ROUTES, TV_MUSIC_ROUTES } from "./app-routes";
import { PlaybackSessionId, UserId } from "./ids";
import { PlaybackTokenInvalid, QualityChoice, StreamId } from "./media-playback";
import { PlaybackMode } from "./models/playback";
import { RequestId } from "./request-id";
import { ordinaryKinds } from "./segments";
import { SLEEP_MAX_HOURS } from "./sleep-timer";
import { EpochMillis } from "./units";

/** Paths of the log and diagnostics routes, relative to the media service's base URL. */
export const DIAGNOSTICS_ROUTES = {
  logs: "/api/logs",
  clientEvents: "/api/playback/diagnostics",
  clientErrors: "/api/client-errors",
  appEvents: "/api/app-events",
  deviceEvents: "/api/device-events",
} as const;

/** A log level as a record carries it. */
export const LogLevel = Schema.Literals(["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"]);

/** A log level as a record carries it. */
export type LogLevel = typeof LogLevel.Type;

/** Every level from least to most severe. */
export const LOG_LEVELS: ReadonlyArray<LogLevel> = LogLevel.literals;

/** Whether `level` is at least as severe as `minimum`. */
export const atLeast = (level: LogLevel, minimum: LogLevel): boolean =>
  LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(minimum);

/**
 * One retained log line: Effect's structured log format. `message` is the event name, such as
 * `MediaRoutes.slow_segment`; `annotations` carry its fields, such as `sessionId` and `streamId`.
 */
export const LogRecord = Schema.Struct({
  /** ISO 8601 time the line was logged. */
  timestamp: Schema.String,
  level: LogLevel,
  message: Schema.Json,
  annotations: Schema.Record(Schema.String, Schema.Json),
  spans: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
  cause: Schema.optional(Schema.String),
  fiberId: Schema.optional(Schema.String),
});

/** One retained log line. */
export interface LogRecord extends Schema.Schema.Type<typeof LogRecord> {}

/** The most records one request returns before following. */
export const MAX_LOG_LIMIT = 5000;

/**
 * Which retained records to read: every filter given must match, and the answer is the last
 * `limit` matching records in time order.
 */
export const LogFilter = Schema.Struct({
  /** Records at or after this instant. */
  since: Schema.optional(EpochMillis),
  /** Records before this instant. */
  until: Schema.optional(EpochMillis),
  /** The least severe level returned. */
  level: Schema.optional(LogLevel),
  sessionId: Schema.optional(PlaybackSessionId),
  streamId: Schema.optional(Schema.String),
  /** Only timed requests and segment loads that took at least this many milliseconds. */
  slowMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Case-insensitive text the record's JSON line contains. */
  grep: Schema.optional(Schema.String.check(Schema.isBetweenLength(1, 200))),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOG_LIMIT })),
  ),
});

/** Which retained records to read. */
export interface LogFilter extends Schema.Schema.Type<typeof LogFilter> {}

/**
 * The retained records a `LogFilter` matches, as the `diagnostics.logs` command answers them.
 */
export const RetainedLog = Schema.Struct({
  /** Oldest first. */
  records: Schema.Array(LogRecord),
  /** Older records may match too: the filter's limit was reached first. */
  truncated: Schema.Boolean,
  /**
   * Since when the media service has not been able to write or read its retained log; null while
   * it can. Records logged since then went to its standard output only.
   */
  unavailableSince: Schema.NullOr(EpochMillis),
});

/** The retained records a `LogFilter` matches. */
export interface RetainedLog extends Schema.Schema.Type<typeof RetainedLog> {}

/**
 * A `LogFilter` for `POST /api/logs`, which streams its answer as NDJSON. With `follow` it sends
 * the matching records and then each new matching record as it is logged, until the client
 * disconnects; `until` is not allowed with it.
 */
export const LogQuery = Schema.Struct({
  ...LogFilter.fields,
  follow: Schema.optional(Schema.Boolean),
});

/** A `LogFilter` for `POST /api/logs`, followed on request. */
export interface LogQuery extends Schema.Schema.Type<typeof LogQuery> {}

/**
 * Response header that is `true` when earlier records may match too: `limit` was reached before
 * the oldest file. Narrow the query or raise the limit to see them.
 */
export const LOG_TRUNCATED_HEADER = "x-media-log-truncated";

/**
 * Response header present when the media service cannot write or read its retained log: the ISO
 * 8601 time it began failing. Records logged since then went to its standard output only.
 */
export const LOG_UNAVAILABLE_SINCE_HEADER = "x-media-log-unavailable-since";

/** How long before its batch a player's or device's event may have happened, at most. */
export const MAX_EVENT_AGE_MS = 600_000;

const AgeMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_EVENT_AGE_MS }));

const Seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * How a player plays the stream: hls.js or the browser's video element in the movies web app,
 * AVPlayer on iOS, and in the music web app its gapless `mse` engine, plain `html-audio`, or a
 * `cast` receiver it drives.
 */
export const PlayerEngine = Schema.Literals([
  "hls.js",
  "html-video",
  "avplayer",
  "mse",
  "html-audio",
  "cast",
]);

/** How a player plays the stream. */
export type PlayerEngine = typeof PlayerEngine.Type;

/**
 * What a player did to get playing again, or the recovery the SDK chose. A music player plays a
 * `transcode` once a song's original failed, and plays through `html-audio` once its gapless
 * engine failed.
 */
export const RecoveryAction = Schema.Literals([
  "reload-playlist",
  "renegotiate",
  "new-session",
  "retry-later",
  "try-another-way",
  "media-error-recovery",
  "transcode",
  "html-audio",
]);

/** What a player did to get playing again. */
export type RecoveryAction = typeof RecoveryAction.Type;

const WaitEndedBy = Schema.Literals(["playing", "paused", "closed"]);

/**
 * Milliseconds from the viewer's play intent to each startup stage the player saw. A stage the
 * player cannot observe, or did not reach, is absent: AVPlayer reports no segment loads, and
 * direct play loads no playlist or segments.
 */
export const StartupStages = Schema.Struct({
  /** The service answered the negotiation with a stream. */
  negotiatedMs: Schema.optional(Count),
  /** The player loaded the stream's playlist. */
  manifestLoadedMs: Schema.optional(Count),
  /** The player loaded the stream's first media segment. */
  firstFragmentMs: Schema.optional(Count),
  /** The player showed the stream's first frame. */
  firstFrameMs: Schema.optional(Count),
});

/** Milliseconds from the viewer's play intent to each startup stage the player saw. */
export interface StartupStages extends Schema.Schema.Type<typeof StartupStages> {}

/** A language tag as a player's diagnostics carry it: short and bounded, as the file names it. */
export const LanguageTag = Schema.String.check(Schema.isBetweenLength(1, 16));

/** A language tag as a player's diagnostics carry it. */
export type LanguageTag = typeof LanguageTag.Type;

/** The audio rendition a stream plays, as the player receives it. */
export const AudioRendition = Schema.Struct({
  /** ffmpeg codec name, such as `aac` or `eac3`. */
  codec: Schema.String.check(Schema.isBetweenLength(1, 32)),
  channels: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  /** The track's language tag, absent when the file names none. */
  language: Schema.optional(LanguageTag),
});

/** The audio rendition a stream plays. */
export interface AudioRendition extends Schema.Schema.Type<typeof AudioRendition> {}

/** The largest drift sample the service accepts, in milliseconds either way. */
export const MAX_DRIFT_MS = 60_000;

/** The most drift samples one `DriftSampled` report summarizes. */
export const DRIFT_WINDOW_SAMPLES = 6;

const DriftMs = Schema.Int.check(
  Schema.isBetween({ minimum: -MAX_DRIFT_MS, maximum: MAX_DRIFT_MS }),
);

/** How many drift samples there were, their median, and the one furthest from zero. */
export interface DriftSummary {
  readonly samples: number;
  readonly medianMs: number;
  readonly worstMs: number;
}

/** The summary of drift samples `values`, in milliseconds; the median is rounded. */
export const summarizeDrift = (values: readonly [number, ...Array<number>]): DriftSummary => {
  const sorted = values.toSorted((left, right) => left - right);

  const centre = sorted.slice(
    Math.floor((sorted.length - 1) / 2),
    Math.floor(sorted.length / 2) + 1,
  );

  return {
    samples: values.length,
    medianMs: Math.round(centre.reduce((total, ms) => total + ms, 0) / centre.length),
    worstMs: values.reduce((worst, ms) => (Math.abs(ms) > Math.abs(worst) ? ms : worst)),
  };
};

/**
 * An Apple hardware identifier such as `AppleTV5,3`, `iPhone15,2`, or `iPad13,16`. Nothing else
 * can ride in it.
 */
export const DeviceModel = Schema.String.check(
  Schema.isPattern(/^(?:AppleTV|iPhone|iPad)\d{1,2},\d{1,2}$/u),
);

/** An Apple hardware identifier such as `AppleTV5,3`, `iPhone15,2`, or `iPad13,16`. */
export type DeviceModel = typeof DeviceModel.Type;

/** Slowest playback speed a movies player offers. */
export const MIN_PLAYBACK_RATE = 0.5;

/** Fastest playback speed a movies player offers. */
export const MAX_PLAYBACK_RATE = 2;

const PlaybackRate = Schema.Finite.check(
  Schema.isBetween({ minimum: MIN_PLAYBACK_RATE, maximum: MAX_PLAYBACK_RATE }),
);

/** Largest subtitle timing shift a movies player allows, in milliseconds either way. */
export const MAX_SUBTITLE_DELAY_MS = 30_000;

const SubtitleDelayMs = Schema.Int.check(
  Schema.isBetween({ minimum: -MAX_SUBTITLE_DELAY_MS, maximum: MAX_SUBTITLE_DELAY_MS }),
);

/** Longest sleep timer a player accepts, in minutes (23 h 59 m). */
export const MAX_SLEEP_TIMER_MINUTES = SLEEP_MAX_HOURS * 60 + 59;

const SleepTimerMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_SLEEP_TIMER_MINUTES }),
);

/** What paused playback. */
export const PauseBy = Schema.Literals(["viewer", "sleep-timer", "still-watching"]);

/** What paused playback. */
export type PauseBy = typeof PauseBy.Type;

/** A segment kind a viewer can skip to the end of (credits are never skipped). */
export const SkippableSegmentKind = Schema.Literals(ordinaryKinds);

/** A segment kind a viewer can skip to the end of. */
export type SkippableSegmentKind = typeof SkippableSegmentKind.Type;

/** A subtitle track a viewer turned on: embedded by its ffmpeg stream index, or sidecar. */
export const SubtitleChoice = Schema.Union([
  Schema.Struct({
    source: Schema.Literal("embedded"),
    streamIndex: Count,
    language: Schema.optionalKey(LanguageTag),
  }),
  Schema.Struct({
    source: Schema.Literal("sidecar"),
    language: Schema.optionalKey(LanguageTag),
  }),
]);

/** A subtitle track a viewer turned on. */
export type SubtitleChoice = typeof SubtitleChoice.Type;

/** A sleep timer setting: a bounded number of minutes, end of the episode, or off. */
export const SleepTimerChoice = Schema.Union([
  Schema.Literals(["item-end", "off"]),
  SleepTimerMinutes,
]);

/** A sleep timer setting. */
export type SleepTimerChoice = typeof SleepTimerChoice.Type;

/** How playback moved to another episode. */
export const EpisodeHow = Schema.Literals([
  "next-button",
  "previous-button",
  "play-next",
  "countdown",
  "list",
]);

/** How playback moved to another episode. */
export type EpisodeHow = typeof EpisodeHow.Type;

/**
 * Something the viewer did in a movies player. Every field is a number or a member of a fixed set;
 * the only text is a bounded language tag, never a title, name, or label from the library.
 */
export const ViewerAction = Schema.TaggedUnion({
  Play: {},
  Pause: { by: PauseBy },
  Seek: { toSeconds: Seconds },
  Skip: { segment: SkippableSegmentKind, toSeconds: Seconds },
  /** Another version of the same film or episode, such as a director's cut. */
  Version: {},
  Quality: { choice: QualityChoice },
  Speed: { rate: PlaybackRate },
  AudioTrack: { streamIndex: Count, language: Schema.optionalKey(LanguageTag) },
  /** `null` turns subtitles off; otherwise the chosen embedded or sidecar track. */
  Subtitles: { track: Schema.NullOr(SubtitleChoice) },
  SubtitleDelay: { delayMs: SubtitleDelayMs },
  SubtitleBurnIn: { on: Schema.Boolean },
  SleepTimer: { choice: SleepTimerChoice },
  Episode: { how: EpisodeHow },
  Retry: {},
  LowerQuality: {},
});

/** Something the viewer did in a movies player. */
export type ViewerAction = typeof ViewerAction.Type;

/** Something a player saw. */
export const PlayerObservation = Schema.TaggedUnion({
  /** A stream was attached to the player, with its audio rendition and device model when known. */
  Attached: {
    mode: PlaybackMode,
    engine: PlayerEngine,
    audio: Schema.optional(AudioRendition),
    deviceModel: Schema.optionalKey(DeviceModel),
  },
  /**
   * The player waited `durationMs` for the playback session's stream to play for the first time,
   * then it played, the viewer paused, or the player closed. Never a stall. `stages` splits the
   * time from the viewer's play intent, from players that measure it.
   */
  StartupEnded: {
    positionSeconds: Seconds,
    durationMs: Count,
    endedBy: WaitEndedBy,
    stages: Schema.optional(StartupStages),
  },
  /**
   * Playback stopped to wait for data while the viewer wanted it to play, after the playback
   * session had played. Music players leave out what they hold buffered, which their engines do
   * not say.
   */
  BufferingStarted: { positionSeconds: Seconds, bufferedAheadSeconds: Schema.optional(Seconds) },
  /** Playback went on after a stall, the viewer paused instead, or the player closed during it. */
  BufferingEnded: {
    positionSeconds: Seconds,
    bufferedAheadSeconds: Schema.optional(Seconds),
    durationMs: Count,
    endedBy: WaitEndedBy,
  },
  /** A media, decoder, or network error the player reported. */
  PlayerError: {
    source: PlayerEngine,
    kind: Schema.String.check(Schema.isBetweenLength(1, 64)),
    detail: Schema.String.check(Schema.isMaxLength(300)),
    fatal: Schema.Boolean,
    status: Schema.optional(Schema.Int),
  },
  /** Frames the decoder dropped since the previous report, out of those it decoded. */
  DroppedFrames: { dropped: Count, decoded: Count },
  /**
   * hls.js finished loading one segment. `index` counts the loads of the playback session from 0,
   * from players that count them.
   */
  FragmentLoaded: {
    segment: Count,
    durationMs: Count,
    firstByteMs: Count,
    bytes: Count,
    index: Schema.optional(Count),
  },
  /** The player recovered, or tried to, from a failure. */
  Recovery: { action: RecoveryAction, reason: Schema.String.check(Schema.isMaxLength(120)) },
  /** Something the viewer did in a movies player at `positionSeconds`. */
  ViewerActed: { positionSeconds: Seconds, action: ViewerAction },
  /**
   * Audio/video drift over one window of samples while playing (`DRIFT_WINDOW_SAMPLES` at most).
   * A sample is how far the media time of the video frame being shown is ahead of the media clock
   * at the moment it shows, in milliseconds. Browsers drive the media clock from the audio output,
   * so a negative value means the picture trails the sound. Players without frame presentation
   * times (AVPlayer through expo-video) send none.
   */
  DriftSampled: {
    samples: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: DRIFT_WINDOW_SAMPLES })),
    medianMs: DriftMs,
    /** The sample furthest from zero, with its sign. */
    worstMs: DriftMs,
  },
  /**
   * A music player asked for a new ticket for the song it plays, and got one or not. `trigger`
   * says why: `due`, the ticket was near its expiry when the song played or seeked; `refused`, the
   * media server refused the stream; `expired`, the engine reported the ticket expired. A new
   * ticket starts another playback of the same start of the song. With `abandoned`, the start
   * ended while the ticket was on its way, so the player stopped waiting for it; `renewed` is then
   * false.
   */
  TicketRenewal: {
    trigger: Schema.Literals(["due", "refused", "expired"]),
    renewed: Schema.Boolean,
    abandoned: Schema.optional(Schema.Literal(true)),
  },
  /**
   * A music player stopped trying to play the song and showed why: `refused`, the media server
   * would not give or serve a stream for it, even on a new ticket; `failed`, every way the player
   * tried to play it failed.
   */
  Unplayable: { reason: Schema.Literals(["refused", "failed"]) },
  /**
   * The player left out `count` events of this start of a song, past the lines it sends for one
   * start or in one minute; it sends the count once, as the start ends or the page or app goes
   * away. With `earlierStarts`, the count also holds events of earlier starts whose own counts came
   * in a minute with no room left.
   */
  EventsDropped: {
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    earlierStarts: Schema.optional(Schema.Literal(true)),
  },
});

/** Something a player saw. */
export type PlayerObservation = typeof PlayerObservation.Type;

/** An observation as a batch carries it: how long before the batch, and in which stream. */
export const ClientDiagnosticEvent = Schema.Struct({
  ageMs: AgeMs,
  /** The HLS stream playing, absent for direct play. */
  streamId: Schema.optional(StreamId),
  observation: PlayerObservation,
});

/** An observation as a batch carries it. */
export interface ClientDiagnosticEvent extends Schema.Schema.Type<typeof ClientDiagnosticEvent> {}

/** The most events one batch may carry. */
export const MAX_CLIENT_EVENTS = 100;

/** The platform a player runs on. */
export const ClientPlatform = Schema.Literals(["web", "ios", "tvos"]);

/** The platform a player runs on. */
export type ClientPlatform = typeof ClientPlatform.Type;

/** The Apple platforms whose apps send app events. */
export const ApplePlatform = ClientPlatform.pick(["ios", "tvos"]);

/** The Apple platforms whose apps send app events. */
export type ApplePlatform = typeof ApplePlatform.Type;

/**
 * The playback id a music ticket signs (`music.play.start`'s `playbackId`): lowercase letters,
 * digits, and dashes, so no other text can ride in it.
 */
export const MusicPlaybackId = PlaybackSessionId.check(Schema.isPattern(/^[a-z0-9-]{1,64}$/u));

/** A batch of a player's events for the session its playback token names. */
export const ClientDiagnosticsRequest = Schema.Struct({
  /** The session's playback token; a session that has ended still accepts its last events. */
  token: Schema.Redacted(Schema.String),
  platform: ClientPlatform,
  /**
   * The first playback of the start of a song this session goes on with, from a music player
   * that started another playback of the same start: to renew its ticket, or to play a transcode
   * or another engine after a failure. Absent for a start's first playback. The timeline of a
   * start joins its playbacks of the same account.
   */
  startId: Schema.optionalKey(MusicPlaybackId),
  events: Schema.Array(ClientDiagnosticEvent).check(Schema.isBetweenLength(1, MAX_CLIENT_EVENTS)),
});

/** A batch of a player's events. */
export interface ClientDiagnosticsRequest extends Schema.Schema.Type<
  typeof ClientDiagnosticsRequest
> {}

/** The session sent more events than the service keeps. Drop the batch. */
export class DiagnosticsRateLimited extends Schema.TaggedError<
  DiagnosticsRateLimited,
  { readonly brand: unique symbol }
>()("DiagnosticsRateLimited", { retryAfterSeconds: Schema.Int }, { httpApiStatus: 429 }) {
  override get message(): string {
    return `Diagnostics rate limited: retry after ${this.retryAfterSeconds} s`;
  }
}

/** Failures of `POST /api/playback/diagnostics`. */
export const ClientDiagnosticsErrors = [PlaybackTokenInvalid, DiagnosticsRateLimited] as const;

/** The longest each text field of a `ClientErrorReport` may be; apps cut longer values to fit. */
export const CLIENT_ERROR_LIMITS = {
  appVersion: 64,
  route: 256,
  name: 128,
  message: 1000,
  stack: 4000,
  sessionId: 128,
} as const;

const Text = (maxLength: number) => Schema.String.check(Schema.isBetweenLength(1, maxLength));

/** Where an app caught an error. */
export const ClientErrorKind = Schema.Literals([
  "route",
  "render",
  "uncaught",
  "unhandled-rejection",
]);

/** Where an app caught an error. */
export type ClientErrorKind = typeof ClientErrorKind.Type;

/**
 * Which Lar app sent a report: movies and music, on the web and on iOS, and the account app, on the
 * web only. Error reports and app events name it the same way, as `app` on each log line.
 */
export const AppName = Schema.Literals(["movies", "music", "account"]);

/** Which Lar app sent a report. */
export type AppName = typeof AppName.Type;

/** The Lar apps that run on iOS and send app events. */
export const IosAppName = AppName.pick(["movies", "music"]);

/** The Lar apps that run on iOS. */
export type IosAppName = typeof IosAppName.Type;

/** An unexpected error an app caught, for the retained log. */
export const ClientErrorReport = Schema.Struct({
  platform: ClientPlatform,
  app: AppName,
  appVersion: Text(CLIENT_ERROR_LIMITS.appVersion),
  kind: ClientErrorKind,
  /** The path or screen the app showed, such as `/titles/abc`. */
  route: Text(CLIENT_ERROR_LIMITS.route),
  name: Text(CLIENT_ERROR_LIMITS.name),
  message: Schema.String.check(Schema.isMaxLength(CLIENT_ERROR_LIMITS.message)),
  stack: Schema.optionalKey(Text(CLIENT_ERROR_LIMITS.stack)),
  /** The media service request that failed, when the error is an SDK error that names one. */
  requestId: Schema.optionalKey(RequestId),
  /** The playback session playing then, when the app knows it. */
  sessionId: Schema.optionalKey(
    PlaybackSessionId.check(Schema.isMaxLength(CLIENT_ERROR_LIMITS.sessionId)),
  ),
});

/** An unexpected error an app caught. */
export interface ClientErrorReport extends Schema.Schema.Type<typeof ClientErrorReport> {}

/**
 * An app's release as it reports it: three numbers, and a pre-release of `alpha`, `beta`, or `rc`
 * with its number, such as `0.9.0` or `0.10.0-rc.1`. Nothing else, so no text can ride in it.
 */
export const AppRelease = Schema.String.check(
  Schema.isPattern(
    /^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}(?:-(?:alpha|beta|rc)\.(?:0|[1-9]\d{0,3}))?$/u,
  ),
);

/**
 * Where the app's JavaScript came from: `embedded` in the app, as in a release build, or a
 * `dev-server` such as Metro, whose launches include fetching it. A frame's position is a position
 * in that bundle.
 */
export const BundleOrigin = Schema.Literals(["embedded", "dev-server"]);

/** Where the app's JavaScript came from. */
export type BundleOrigin = typeof BundleOrigin.Type;

/** The longest duration an app event carries; a slower launch or screen open is not reported. */
export const MAX_APP_TIMING_MS = 600_000;

const TimingMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_APP_TIMING_MS }));

/**
 * Where the content a screen first showed came from: the server, the downloads on the device, or
 * the answers the device saved at an earlier launch.
 */
export const ContentSource = Schema.Literals(["network", "downloads", "saved"]);

/** Where the content a screen first showed came from. */
export type ContentSource = typeof ContentSource.Type;

/**
 * A screen whose opening an app times: a movies title, or a music album, artist, or playlist.
 */
export const TimedScreen = Schema.Literals(["title", "album", "artist", "playlist"]);

/** A screen whose opening an app times. */
export type TimedScreen = typeof TimedScreen.Type;

/**
 * Whether an opened screen had its content when it mounted: `kept`, the SDK already held its
 * query, as after an earlier visit; or `fetched`, the screen asked for it and waited.
 */
export const OpenCache = Schema.Literals(["kept", "fetched"]);

/** Whether an opened screen had its content when it mounted. */
export type OpenCache = typeof OpenCache.Type;

/**
 * One timing's two ends, each a display refresh a frame mark over the content saw, in milliseconds
 * from the timing's start:
 *
 * - `readyMs`: the first refresh after the real content (not a placeholder) was committed and laid
 *   out, wherever it stood then: under the splash screen, or partway through a slide-in. Work that
 *   gets the content sooner, such as preloading, moves it.
 * - `atRestMs`: the first refresh that shows the content as it rests: in its place with any
 *   transition over, faded in, and uncovered. It is never earlier than `readyMs`, and a fixed-length
 *   transition sets its floor; it is the most a person can see.
 *
 * Each `…Hitched` says the refresh came after one or more the app missed: the frame before it was
 * heavy and can show a refresh or more after the time given, so a reader can drop or widen it.
 */
const frameTimingFields = {
  readyMs: TimingMs,
  readyHitched: Schema.Boolean,
  atRestMs: TimingMs,
  atRestHitched: Schema.Boolean,
} as const;

const readyFirst = Schema.makeFilter(
  (timing: { readonly readyMs: number; readonly atRestMs: number }) =>
    timing.readyMs <= timing.atRestMs,
  { title: "content ready no later than at rest" },
);

/** One timing's two ends: content ready and content at rest. */
export const FrameTimings = Schema.Struct(frameTimingFields).check(readyFirst);

/** One timing's two ends. */
export interface FrameTimings extends Schema.Schema.Type<typeof FrameTimings> {}

/** Home's content timing at launch, and where the content came from. */
const HomeContentTimings = Schema.Struct({ ...frameTimingFields, source: ContentSource }).check(
  readyFirst,
);

/** A route pattern of the iOS movies app, or `unknown` before its first screen or for any other. */
export const MoviesRoute = Schema.Literals([...MOVIES_ROUTES, "unknown"]);

/** A route pattern of the iOS music app, or `unknown`. */
export const MusicRoute = Schema.Literals([...MUSIC_ROUTES, "unknown"]);

/** A route pattern of the Apple TV movies app, or `unknown`. */
export const TvMoviesRoute = Schema.Literals([...TV_MOVIES_ROUTES, "unknown"]);

/** A route pattern of the Apple TV music app, or `unknown`. */
export const TvMusicRoute = Schema.Literals([...TV_MUSIC_ROUTES, "unknown"]);

/** A route pattern of any Apple app, or `unknown`. */
export const AppRoute = Schema.Union([MoviesRoute, MusicRoute, TvMoviesRoute, TvMusicRoute]);

/** A route pattern of any Apple app, or `unknown`. */
export type AppRoute = typeof AppRoute.Type;

/** Each platform and app's own route patterns, with `unknown`. */
export const APP_ROUTE: Readonly<
  Record<ApplePlatform, Readonly<Record<IosAppName, Schema.Schema<AppRoute>>>>
> = {
  ios: {
    movies: MoviesRoute,
    music: MusicRoute,
  },
  tvos: {
    movies: TvMoviesRoute,
    music: TvMusicRoute,
  },
};

/**
 * What kind of error was caught, from a list fixed in the code: one of JavaScript's own error
 * types; a tagged error of the SDK, the contracts, or Effect; `NotAnError` for a thrown value that
 * is no error; or `Other`. A type's name, never the error's.
 */
export const ErrorClass = Schema.Literals([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
  "Unauthenticated",
  "Forbidden",
  "NotFound",
  "InvalidArgs",
  "Conflict",
  "Expired",
  "RateLimited",
  "Internal",
  "TransportError",
  "ProtocolError",
  "TokenStorageError",
  "SignInWaiting",
  "DeviceSignInRefused",
  "PlaybackTokenInvalid",
  "PlaybackSessionEnded",
  "UnsupportedPlayback",
  "MediaFileNotFound",
  "StreamNotFound",
  "StreamGenerationGone",
  "StreamAccessDenied",
  "TranscodeCapacityReached",
  "InsufficientTranscodeSpace",
  "TranscodeFailed",
  "DiagnosticsRateLimited",
  "SchemaError",
  "NoSuchElementError",
  "TimeoutError",
  "UnknownError",
  "IllegalArgumentError",
  "ExceededCapacityError",
  "NotAnError",
  "Other",
]);

/** What kind of error was caught. */
export type ErrorClass = typeof ErrorClass.Type;

/** The most stack frames an error report carries. */
export const MAX_ERROR_FRAMES = 8;

/**
 * Which code a stack frame runs in: the app's JavaScript `bundle`, `native` code, or `other`
 * JavaScript, such as code a debugger evaluated or the engine's own.
 */
export const FrameSource = Schema.Literals(["bundle", "native", "other"]);

/** Which code a stack frame runs in. */
export type FrameSource = typeof FrameSource.Type;

/** The largest line or column a stack frame carries. */
export const MAX_FRAME_POSITION = 100_000_000;

const Position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_FRAME_POSITION }));

/**
 * One frame of an error's stack, as numbers: which code it runs in and the line and column there,
 * 0 when the stack gives none. A `bundle` frame's position turns back into a source file, line, and
 * function with the source map of the bundle the batch names (`release`, `bundle`).
 */
export const ErrorFrame = Schema.Struct({ source: FrameSource, line: Position, column: Position });

/** One frame of an error's stack. */
export interface ErrorFrame extends Schema.Schema.Type<typeof ErrorFrame> {}

/**
 * Something an app reports about itself. Every field is a number or a member of a set fixed in the
 * code; no string the running app reads, from the person, the library, the server, or an error,
 * reaches the server, which refuses any other value or field.
 *
 * Each timing is named for the pixels it ends on, and runs on the device's monotonic clock.
 */
export const AppEvent = Schema.TaggedUnion({
  /**
   * A cold launch that landed on Home. Every time runs from the process start the kernel records,
   * an instant before the app's first frame that no screen shows. `firstScreen` times Home's
   * screen, loading or not: ready once React committed it, at rest once the splash screen is gone.
   * `homeContent` times Home's real content (its rows and titles, not their artwork), and is
   * missing when Home drew none within a minute.
   */
  Launched: {
    firstScreen: FrameTimings,
    homeContent: Schema.optionalKey(HomeContentTimings),
  },
  /**
   * A press opened a timed screen. `content` runs from the touch that ended the press: ready once
   * the screen's real content is committed and laid out, which a preload can bring forward to the
   * push's first frame; at rest once the push has ended with it in place.
   */
  ScreenOpened: { screen: TimedScreen, cache: OpenCache, content: FrameTimings },
  /**
   * An unexpected error the app caught on the screen of route pattern `route`. A `fatal` error
   * ended the app; it was saved on the device and sent at the next launch.
   */
  ErrorCaught: {
    kind: ClientErrorKind,
    fatal: Schema.Boolean,
    route: AppRoute,
    errorClass: ErrorClass,
    frames: Schema.Array(ErrorFrame).check(Schema.isMaxLength(MAX_ERROR_FRAMES)),
    /** The media service request that failed, when the error is an SDK error that names one. */
    requestId: Schema.optionalKey(RequestId),
  },
});

/** Something an app reports about itself. */
export type AppEvent = typeof AppEvent.Type;

/** The longest an app event waits on the device; a crash report waits for the next launch. */
export const MAX_APP_EVENT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** An app event as a batch carries it: how long before the batch it happened. */
export const QueuedAppEvent = Schema.Struct({
  ageMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_APP_EVENT_AGE_MS })),
  event: AppEvent,
});

/** An app event as a batch carries it. */
export interface QueuedAppEvent extends Schema.Schema.Type<typeof QueuedAppEvent> {}

/** The most events one batch of app events may carry. */
export const MAX_APP_EVENTS = 50;

/**
 * The most bytes a batch of app events may take as JSON. The largest batch the schema accepts fits
 * well inside it; the service stops reading a body at this size.
 */
export const MAX_APP_EVENTS_BYTES = 96 * 1024;

/** Whether every error report in `request` names one of its own platform and app's route patterns. */
const routesAreTheApps = (request: {
  readonly platform: ApplePlatform;
  readonly app: IosAppName;
  readonly events: ReadonlyArray<{ readonly event: AppEvent }>;
}): boolean =>
  request.events.every(
    ({ event }) =>
      !AppEvent.guards.ErrorCaught(event) ||
      Schema.is(APP_ROUTE[request.platform][request.app])(event.route),
  );

/** A batch of an app's events, sent as the signed-in person to `POST /api/app-events`. */
export const AppEventsRequest = Schema.Struct({
  platform: ApplePlatform,
  app: IosAppName,
  release: AppRelease,
  bundle: BundleOrigin,
  /** The app runs development JavaScript, whose timings run several times slower than a release's. */
  development: Schema.Boolean,
  events: Schema.Array(QueuedAppEvent).check(Schema.isBetweenLength(1, MAX_APP_EVENTS)),
}).check(Schema.makeFilter(routesAreTheApps, { title: "each error names its own app's route" }));

/** A batch of an app's events. */
export interface AppEventsRequest extends Schema.Schema.Type<typeof AppEventsRequest> {}

/** The longest lag or hold a device event carries, in milliseconds; a client clamps to it. */
export const MAX_DEVICE_SPAN_MS = 86_400_000;

const SpanMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_DEVICE_SPAN_MS }));

const LagMs = Schema.Int.check(
  Schema.isBetween({ minimum: -MAX_DEVICE_SPAN_MS, maximum: MAX_DEVICE_SPAN_MS }),
);

/** A core record's id, such as a device's or a Jam's: lowercase letters and digits only. */
export const CoreRecordId = Schema.String.check(Schema.isPattern(/^[0-9a-z]{1,64}$/u));

/**
 * What became of a Connect request that reached a playing device (ADR 0018):
 *
 * - `applied`: it played, paused, sought, or stopped, or the load it asked for started.
 * - `stale`: its revision was at or below one this device had already handled.
 * - `not-leading`: this tab does not speak for the browser's device, or the device had not started.
 * - `following-jam`: the device follows a Jam, which controls it, so the request applied nothing.
 * - `other-song`, `nothing-playing`: a play, pause, or seek for another song than the one loaded
 *   here, or with none loaded, settled without applying.
 * - `steer-refused`: the player had no song to play, pause, or seek.
 * - `load-gone`: a load the device had replaced, failed, or moved on from.
 * - `load-replaced`: a load still starting that a newer request replaced.
 * - `queue-write-failed`, `album-fetch-failed`: the load's new queue, or its album's songs, failed.
 * - `unknown-item`: a load of something that is neither a song nor an album.
 * - `core-settled`: the core settled a load still starting, as after 30 s without a report.
 */
export const ConnectOutcome = Schema.Literals([
  "applied",
  "stale",
  "not-leading",
  "following-jam",
  "other-song",
  "nothing-playing",
  "steer-refused",
  "load-gone",
  "load-replaced",
  "queue-write-failed",
  "album-fetch-failed",
  "unknown-item",
  "core-settled",
]);

/** What became of a Connect request that reached a playing device. */
export type ConnectOutcome = typeof ConnectOutcome.Type;

/** What a Connect request asked (ADR 0018). */
export const ConnectAskKind = Schema.Literals(["transport", "load", "stop"]);

/** What a Connect request asked. */
export type ConnectAskKind = typeof ConnectAskKind.Type;

/**
 * How a player in a Jam stands (ADR 0017): `following` the clock, `buffering`, `blocked` by the
 * browser's autoplay rule until a tap, `detached` by a listener who may not control and paused their
 * own player, `held` (it paused the Jam for its own stall), `unavailable` (the Jam's song is one
 * this listener may not play, so nothing follows here), or `left` (the player stopped following:
 * the person left or was removed, or the Jam ended).
 */
export const JamFollowState = Schema.Literals([
  "following",
  "buffering",
  "blocked",
  "detached",
  "held",
  "unavailable",
  "left",
]);

/** How a player in a Jam stands. */
export type JamFollowState = typeof JamFollowState.Type;

/**
 * How long a `JamCorrections` summary covers at least, but for the last one before the device
 * leaves its Jam: a page sends at most one each this long, and none for a window it followed in
 * step.
 */
export const JAM_CORRECTIONS_WINDOW_MS = 30_000;

/** A lock-screen, headphone, or Control Center press, as the iOS music app hears it. */
export const SystemPress = Schema.Literals(["play", "pause", "unplugged", "next", "previous"]);

/** A lock-screen, headphone, or Control Center press. */
export type SystemPress = typeof SystemPress.Type;

/**
 * A decision a music device made on its own, for the retained log. Every field is a number, an id,
 * or a member of a set fixed in the code; the server refuses any other field.
 */
export const DeviceObservation = Schema.TaggedUnion({
  /**
   * A Connect request reached an outcome on this device. `lagMs` is the server's time when it was
   * decided minus the request's own server time, null until a report has measured the server's
   * clock; `heldMs` is how long this device held it from when the core first showed it here.
   */
  ConnectRequest: {
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    ask: ConnectAskKind,
    outcome: ConnectOutcome,
    lagMs: Schema.NullOr(LagMs),
    heldMs: SpanMs,
  },
  /** A tap here made `requests` Connect requests moot, up to `revision`. */
  ConnectSuperseded: {
    requests: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  },
  /** This browser tab began or stopped speaking for its device, as another tab took over. */
  ConnectLead: { leading: Schema.Boolean },
  /**
   * The phone began playing its own offline queue, and stopped speaking for itself to Connect, or
   * handed that queue back and speaks again.
   */
  ConnectLocalQueue: { local: Schema.Boolean },
  /** A move of playback to `targetDeviceId` got no answer within the app's wait for one. */
  MoveUnanswered: { targetDeviceId: CoreRecordId },
  /** The player's place in Jam `jamId` changed. */
  JamFollow: { jamId: CoreRecordId, state: JamFollowState },
  /**
   * What the Jam follower corrected over `windowMs` (`JAM_CORRECTIONS_WINDOW_MS` or longer, but for
   * the last before the device left): seeks, rate nudges, and the drift it measured, with the
   * player events it ignored as stale, the clock samples it threw away, and the listener's moves
   * the Jam refused as the host's to make. Drift is the player's position minus the shared one,
   * positive ahead, clamped to `MAX_DRIFT_MS`.
   */
  JamCorrections: {
    jamId: CoreRecordId,
    windowMs: SpanMs,
    seeks: Count,
    nudges: Count,
    samples: Count,
    medianDriftMs: Schema.NullOr(DriftMs),
    worstDriftMs: Schema.NullOr(DriftMs),
    ignoredEvents: Count,
    droppedClockSamples: Count,
    refusedMoves: Count,
  },
  /** A system press came in older than the person's newest choice, so it applied to nothing. */
  LockScreenIgnored: { press: SystemPress },
  /** The device left out `count` of these events, past its limit. */
  EventsDropped: { count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) },
});

/** A decision a music device made on its own. */
export type DeviceObservation = typeof DeviceObservation.Type;

/**
 * A device event as a batch carries it: how long before the batch it happened, and the playback
 * of the song loaded on the device then, with the start it goes on with when that is another one.
 */
export const QueuedDeviceEvent = Schema.Struct({
  ageMs: AgeMs,
  playbackId: Schema.optionalKey(MusicPlaybackId),
  startId: Schema.optionalKey(MusicPlaybackId),
  event: DeviceObservation,
}).check(
  Schema.makeFilter(
    (queued: { readonly playbackId?: string; readonly startId?: string }) =>
      queued.startId === undefined || queued.playbackId !== undefined,
    { title: "a start names the playback that goes on with it" },
  ),
);

/** A device event as a batch carries it. */
export interface QueuedDeviceEvent extends Schema.Schema.Type<typeof QueuedDeviceEvent> {}

/** The most events one batch of device events may carry. */
export const MAX_DEVICE_EVENTS = 50;

/**
 * The most bytes a batch of device events may take as JSON. The largest batch the schema accepts
 * fits inside it; the service stops reading a body at this size.
 */
export const MAX_DEVICE_EVENTS_BYTES = 32 * 1024;

/** The apps whose devices send device events. */
export const DeviceApp = AppName.pick(["music"]);

/**
 * A batch of a device's events, sent as the signed-in person to `POST /api/device-events`. The
 * person and the device come from the session that sends it, never from the batch.
 */
export const DeviceEventsRequest = Schema.Struct({
  platform: ClientPlatform,
  app: DeviceApp,
  events: Schema.Array(QueuedDeviceEvent).check(Schema.isBetweenLength(1, MAX_DEVICE_EVENTS)),
});

/** A batch of a device's events. */
export interface DeviceEventsRequest extends Schema.Schema.Type<typeof DeviceEventsRequest> {}

/** What a timeline entry records. */
export const TimelineKind = Schema.Literals([
  "stream-started",
  "stream-moved",
  "stream-ended",
  "mode-changed",
  "encoder-failed",
  "slow-segment",
  "request-failed",
  "player-attached",
  "startup",
  "buffering-started",
  "buffering-ended",
  "player-error",
  "dropped-frames",
  "slow-fragment",
  "recovery",
  "viewer-acted",
  "ticket-renewal",
  "unplayable",
  "events-dropped",
  "connect-request",
  "connect-state",
  "connect-move",
  "jam-state",
  "jam-corrections",
  "lock-screen",
  "device-dropped",
]);

/** What a timeline entry records. */
export type TimelineKind = typeof TimelineKind.Type;

/** One thing that happened to a playback session, from the service's or the player's side. */
export const TimelineEntry = Schema.Struct({
  at: EpochMillis,
  /** The playback session the record names; a song's timeline holds each playback of its start. */
  sessionId: PlaybackSessionId,
  /** The media service, the player of the song, or the device's own decisions (`DeviceObservation`). */
  source: Schema.Literals(["server", "player", "device"]),
  kind: TimelineKind,
  level: LogLevel,
  streamId: Schema.NullOr(Schema.String),
  /** One line for people. */
  summary: Schema.String,
  /** The record's fields, such as the latency split of a slow segment. */
  details: Schema.Record(Schema.String, Schema.Json),
});

/** One thing that happened to a playback session. */
export interface TimelineEntry extends Schema.Schema.Type<typeof TimelineEntry> {}

/** One decision a device made, as the retained log holds it. */
export const DeviceEntry = Schema.Struct({
  at: EpochMillis,
  /** The device the sending session is on, or null for a session on no device. */
  deviceId: Schema.NullOr(Schema.String),
  platform: ClientPlatform,
  /** The playback of the song loaded on the device then, or null with none. */
  playbackId: Schema.NullOr(PlaybackSessionId),
  kind: TimelineKind,
  level: LogLevel,
  /** One line for people. */
  summary: Schema.String,
  /** The record's fields, such as a Connect request's revision and lag. */
  details: Schema.Record(Schema.String, Schema.Json),
});

/** One decision a device made. */
export interface DeviceEntry extends Schema.Schema.Type<typeof DeviceEntry> {}

/** A person's device decisions from the retained logs, oldest first. */
export const DeviceDiagnostics = Schema.Struct({
  entries: Schema.Array(DeviceEntry),
  /** Older records may match too: the read's limit was reached first. */
  truncated: Schema.Boolean,
});

/** A person's device decisions from the retained logs. */
export interface DeviceDiagnostics extends Schema.Schema.Type<typeof DeviceDiagnostics> {}

/** Totals over a session's timeline. */
export const DiagnosticsCounts = Schema.Struct({
  streams: Count,
  stalls: Count,
  stalledMs: Count,
  slowSegments: Count,
  failedRequests: Count,
  playerErrors: Count,
  recoveries: Count,
  slowFragments: Count,
  droppedFrames: Count,
});

/** Totals over a session's timeline. */
export interface DiagnosticsCounts extends Schema.Schema.Type<typeof DiagnosticsCounts> {}

/** Drift the player did not or could not measure, and why; never guessed. */
export const DriftNotMeasured = Schema.Struct({
  status: Schema.Literal("not-measured"),
  reason: Schema.String,
});

/**
 * Drift from the player's `DriftSampled` reports: the video frame shown against the media clock,
 * in milliseconds, negative when the picture trails the sound. `medianMs` is the median of the
 * reports' medians.
 */
export const DriftMeasured = Schema.Struct({
  status: Schema.Literal("measured"),
  method: Schema.Literal("video-frame-vs-media-clock"),
  samples: Count,
  medianMs: Schema.Int,
  /** The sample furthest from zero, with its sign. */
  worstMs: Schema.Int,
});

/** Audio/video drift of a playback session. */
export const Drift = Schema.Union([DriftNotMeasured, DriftMeasured]);

/** Audio/video drift of a playback session. */
export type Drift = typeof Drift.Type;

/** The app whose playback a timeline shows. */
export const PlaybackApp = AppName.pick(["movies", "music"]);

/** The app whose playback a timeline shows. */
export type PlaybackApp = typeof PlaybackApp.Type;

/**
 * The timeline of one playback session from the retained logs: a movie's session, or a song's
 * start with every playback it went on with. `missing` names evidence the logs do not hold, so
 * an empty part of the timeline is never mistaken for a clean one.
 */
export const PlaybackDiagnostics = Schema.Struct({
  sessionId: PlaybackSessionId,
  app: PlaybackApp,
  firstSeenAt: EpochMillis,
  lastSeenAt: EpochMillis,
  platform: Schema.NullOr(ClientPlatform),
  counts: DiagnosticsCounts,
  /** Audio/video drift. */
  drift: Drift,
  missing: Schema.Array(Schema.String),
  /** More records matched than one timeline holds; the earliest were left out. */
  truncated: Schema.Boolean,
  entries: Schema.Array(TimelineEntry),
});

/** The timeline of one playback session. */
export interface PlaybackDiagnostics extends Schema.Schema.Type<typeof PlaybackDiagnostics> {}

/** A playback session the retained logs mention, to find its ID. */
export const DiagnosedSession = Schema.Struct({
  sessionId: PlaybackSessionId,
  userId: Schema.NullOr(UserId),
  firstSeenAt: EpochMillis,
  lastSeenAt: EpochMillis,
  platform: Schema.NullOr(ClientPlatform),
  /** Records at `WARN` or above. */
  warnings: Count,
});

/** A playback session the retained logs mention. */
export interface DiagnosedSession extends Schema.Schema.Type<typeof DiagnosedSession> {}
