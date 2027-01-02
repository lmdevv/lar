import {
  atLeast,
  type ClientPlatform,
  type DeviceEntry,
  type DiagnosedSession,
  type DiagnosticsCounts,
  type Drift,
  type DriftSummary,
  type LogRecord,
  type PlaybackApp,
  type PlaybackDiagnostics,
  type TimelineEntry,
  type TimelineKind,
  summarizeDrift,
} from "@lar-media/contracts/diagnostics";
import { PlaybackSessionId, UserId } from "@lar-media/contracts/ids";
import { EpochMillis } from "@lar-media/contracts/units";
import { LogLevel, Option, Predicate, type Schema } from "effect";

import type { StreamEndReason } from "../playback/playback-reporter.ts";
import { LogEvent, SLOW_MS } from "./log-events.ts";

type Annotations = LogRecord["annotations"];

interface Rule {
  readonly kind: TimelineKind;
  readonly source: TimelineEntry["source"];
  readonly summary: (fields: Annotations) => string;
  readonly keep?: (fields: Annotations) => boolean;
}

const text = (value: Schema.Json | undefined): string =>
  value === undefined || value === null
    ? "?"
    : Predicate.isString(value)
      ? value
      : JSON.stringify(value);

const number = (value: Schema.Json | undefined): number => (Predicate.isNumber(value) ? value : 0);

const duration = (value: Schema.Json | undefined): string => {
  const ms = number(value);

  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${String(Math.round(ms))} ms`;
};

const plural = (count: number, one: string): string =>
  `${String(count)} ${one}${count === 1 ? "" : "s"}`;

const medianOf = (values: readonly [number, ...Array<number>]): number => {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : Math.round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2);
};

const pad = (part: number): string => String(part).padStart(2, "0");

const position = (value: Schema.Json | undefined): string => {
  const total = Math.max(0, Math.floor(number(value)));

  return `${String(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
};

/** Compact playback timestamp (`1:30`, `12:03`, `1:02:03`) for viewer action summaries. */
const shortPosition = (value: Schema.Json | undefined): string => {
  const total = Math.max(0, Math.floor(number(value)));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = pad(total % 60);

  return hours > 0
    ? `${String(hours)}:${pad(minutes)}:${seconds}`
    : `${String(minutes)}:${seconds}`;
};

const formatDelaySeconds = (ms: number): string => {
  if (ms === 0) return "0 s";

  const seconds = (Math.abs(ms) / 1000)
    .toFixed(2)
    .replace(/(\.\d)0$/u, "$1")
    .replace(/\.0$/u, "");

  return `${ms > 0 ? "+" : "-"}${seconds} s`;
};

const languageTag = (fields: Annotations): string =>
  Predicate.isString(fields["language"]) ? ` (${fields["language"]})` : "";

const VIEWER_ACTION_SUMMARIES: ReadonlyMap<string, (fields: Annotations, at: string) => string> =
  new Map([
    ["play", (_fields, at) => `Played at ${at}`],
    [
      "pause",
      (fields, at) => {
        const by = text(fields["by"]);

        if (by === "sleep-timer") return `Sleep timer paused playback at ${at}`;

        if (by === "still-watching") return `Still-watching check paused playback at ${at}`;

        return `Paused at ${at}`;
      },
    ],
    ["seek", (fields, at) => `Went from ${at} to ${shortPosition(fields["toSeconds"])}`],
    [
      "skip",
      (fields) => `Skipped the ${text(fields["segment"])} to ${shortPosition(fields["toSeconds"])}`,
    ],
    [
      "quality",
      (fields, at) => {
        const choice = text(fields["choice"]);

        if (choice === "auto") return `Chose Auto quality at ${at}`;

        if (choice === "original") return `Chose Original quality at ${at}`;

        return `Chose ${choice} at ${at}`;
      },
    ],
    ["speed", (fields, at) => `Set speed to ${text(fields["rate"])}x at ${at}`],
    [
      "audio",
      (fields, at) =>
        `Switched audio to stream #${text(fields["streamIndex"])}${languageTag(fields)} at ${at}`,
    ],
    [
      "subtitles",
      (fields, at) => {
        const source = fields["subtitleSource"];

        if (source === null || source === undefined) return `Turned subtitles off at ${at}`;

        if (source === "embedded") {
          return `Chose subtitles stream #${text(fields["streamIndex"])}${languageTag(fields)} at ${at}`;
        }

        return `Chose external subtitles${languageTag(fields)} at ${at}`;
      },
    ],
    [
      "subtitle-delay",
      (fields, at) =>
        `Set subtitle delay to ${formatDelaySeconds(number(fields["delayMs"]))} at ${at}`,
    ],
    [
      "subtitle-burn-in",
      (fields, at) => `Turned subtitle burn-in ${fields["on"] === true ? "on" : "off"} at ${at}`,
    ],
    [
      "sleep-timer",
      (fields, at) => {
        const choice = fields["choice"];

        if (choice === "off") return `Turned sleep timer off at ${at}`;

        if (choice === "item-end") return `Set sleep timer to end of episode at ${at}`;

        return `Set sleep timer to ${plural(number(choice), "minute")} at ${at}`;
      },
    ],
    [
      "episode",
      (fields, at) => {
        const how = text(fields["how"]);

        if (how === "next-button") return `Moved to the next video (next button) at ${at}`;

        if (how === "previous-button") return `Moved to the previous video at ${at}`;

        if (how === "play-next") return `Moved to the next video (play next) at ${at}`;

        if (how === "countdown") return `Autoplay moved to the next video at ${at}`;

        if (how === "list") return `Chose another episode from the list at ${at}`;

        return `Moved to another episode (${how}) at ${at}`;
      },
    ],
    ["version", (_fields, at) => `Switched to another version at ${at}`],
    ["retry", (_fields, at) => `Pressed try again at ${at}`],
    ["lower-quality", (_fields, at) => `Pressed try lower quality at ${at}`],
  ]);

const viewerActedSummary = (fields: Annotations): string => {
  const at = shortPosition(fields["positionSeconds"]);
  const action = text(fields["action"]);

  return VIEWER_ACTION_SUMMARIES.get(action)?.(fields, at) ?? `Viewer action ${action} at ${at}`;
};

const STALL_ENDINGS = new Map([
  ["playing", "playing again"],
  ["paused", "paused by the viewer"],
  ["closed", "the player closed"],
]);

const STARTUP_ENDINGS = new Map([
  ["paused", "the viewer paused"],
  ["closed", "the player closed"],
]);

const STARTUP_STAGES = [
  ["negotiatedMs", "negotiated"],
  ["manifestLoadedMs", "playlist"],
  ["firstFragmentMs", "first segment"],
  ["firstFrameMs", "first frame"],
] as const;

const stagesOf = (fields: Annotations): string => {
  const known = STARTUP_STAGES.flatMap(([field, label]) =>
    Predicate.isNumber(fields[field]) ? [`${label} ${duration(fields[field])}`] : [],
  );

  return known.length === 0 ? "" : `; from play intent: ${known.join(", ")}`;
};

const audioOf = (fields: Annotations): string =>
  Predicate.isString(fields["audioCodec"])
    ? `; audio ${fields["audioCodec"]} ${text(fields["audioChannels"])} ch${Predicate.isString(fields["audioLanguage"]) ? `, ${fields["audioLanguage"]}` : ""}`
    : "";

const deviceModelOf = (fields: Annotations): string =>
  Predicate.isString(fields["deviceModel"]) ? ` (${fields["deviceModel"]})` : "";

const videoOf = (value: Schema.Json | undefined): string | undefined => {
  if (!Predicate.isObject(value) || Array.isArray(value)) return undefined;
  const { codec, width, height, dynamicRange } = value;

  if (
    !Predicate.isString(codec) ||
    !Predicate.isNumber(width) ||
    !Predicate.isNumber(height) ||
    !Predicate.isString(dynamicRange)
  ) {
    return undefined;
  }

  return `${codec} ${String(width)}x${String(height)} ${dynamicRange}`;
};

/** What a stream plays from, and what it delivers when that differs. */
const streamVideoOf = (fields: Annotations): string => {
  const source = videoOf(fields["sourceVideo"]);

  if (source === undefined) return "";
  const output = videoOf(fields["outputVideo"]) ?? source;

  return output === source ? `: ${source}` : `: ${source} to ${output}`;
};

const STREAM_END_REASONS: Record<StreamEndReason, string> = {
  expired: "nothing used it and every playback token that reached it had expired",
  unattended:
    "no playback session reports reached the service and nothing used the stream for ten idle periods",
  "resume-refused": "its player came back while no slot or transcode space was free",
  "capacity-reached": "no transcode slot stayed free for it to start",
  replaced: "a newer negotiation on the same device replaced it",
  stopped: "the player stopped it",
  abandoned: "the player went away before the first segment",
  failed: "the encoder failed",
  shutdown: "the media service shut down",
  "session-ended": "the playback session ended",
};

const END_REASON_TEXTS: ReadonlyMap<string, string> = new Map(Object.entries(STREAM_END_REASONS));

const age = (value: Schema.Json | undefined): string => {
  const ms = number(value);

  return ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : duration(ms);
};

const progressAge = (value: Schema.Json | undefined): string =>
  Predicate.isNumber(value) ? `${age(value)} ago` : "never";

const usage = (fields: Annotations): string =>
  `${text(fields["liveness"])}, last request ${age(fields["lastRequestAgeMs"])} ago, last progress ${progressAge(fields["lastProgressAgeMs"])}`;

const REFUSALS = new Map<string, (fields: Annotations) => string>([
  ["TranscodeCapacityReached", (fields) => `every ${text(fields["slots"])} slot is taken`],
  ["InsufficientTranscodeSpace", () => "the transcode folder is out of space"],
]);

const RENEWAL_TRIGGERS = new Map([
  ["due", "it was near its expiry"],
  ["refused", "the media server refused the stream"],
  ["expired", "the player found it expired"],
]);

const UNPLAYABLE_REASONS = new Map([
  ["refused", "the media server would not serve the song, even on a new ticket"],
  ["failed", "every way the player tried to play the song failed"],
]);

const startAt = (fields: Annotations): string =>
  number(fields["startMs"]) > 0 ? ` from ${position(number(fields["startMs"]) / 1000)}` : "";

/** The line of a music stream request the media service did not serve. */
const unserved = (why: string): Rule => ({
  kind: "request-failed",
  source: "server",
  summary: () => `Stream not served: ${why}`,
});

/** Why a Connect request a device took ended as it did, after `Connect request #<n> (<ask>) `. */
const CONNECT_OUTCOMES: ReadonlyMap<string, string> = new Map([
  ["applied", "applied"],
  ["stale", "dropped: this device had already handled it or a later request"],
  ["not-leading", "not taken: another tab of this browser speaks for the device"],
  ["following-jam", "dropped: this device follows a Jam, which controls it"],
  ["other-song", "settled without applying: it was for another song than the one loaded here"],
  ["nothing-playing", "settled without applying: no song was loaded here"],
  ["steer-refused", "settled without applying: the player had no song to play, pause, or seek"],
  ["load-gone", "dropped: the load it asked for was replaced, failed, or moved on from here"],
  ["load-replaced", "dropped while it started: a newer request replaced it"],
  ["queue-write-failed", "dropped: writing its new queue failed"],
  ["album-fetch-failed", "dropped: reading the album's songs failed"],
  ["unknown-item", "dropped: it named neither a song nor an album"],
  ["core-settled", "dropped while it started: the core settled it, as after 30 s with no report"],
]);

const JAM_STATES: ReadonlyMap<string, string> = new Map([
  ["following", "Following the Jam's clock"],
  ["buffering", "Buffering in the Jam; it catches up once it plays again"],
  ["blocked", "The browser blocked autoplay: the Jam plays here only after a tap"],
  [
    "detached",
    "Paused here by a listener who may not control the Jam: not following until they play",
  ],
  ["held", "Paused the Jam for this player's stall, until it plays again"],
  ["unavailable", "The Jam's song is one this listener may not play: nothing plays here"],
  ["left", "Stopped following the Jam: the person left or was removed, or the Jam ended"],
]);

/** A request's lag, or why there is none. */
const lagOf = (fields: Annotations): string =>
  Predicate.isNumber(fields["lagMs"])
    ? `${duration(fields["lagMs"])} after it was made`
    : "lag unknown: the server's clock was not measured yet";

const jamDriftOf = (fields: Annotations): string =>
  Predicate.isNumber(fields["medianDriftMs"])
    ? `; drift median ${String(fields["medianDriftMs"])} ms, worst ${text(fields["worstDriftMs"])} ms over ${plural(number(fields["samples"]), "sample")}`
    : "";

/** The lines of the decisions a music device reports (`DeviceObservation`). */
const DEVICE_RULES: ReadonlyArray<readonly [string, Rule]> = [
  [
    LogEvent.connectRequest,
    {
      kind: "connect-request",
      source: "device",
      summary: (fields) =>
        `Connect request #${text(fields["revision"])} (${text(fields["ask"])}) ${CONNECT_OUTCOMES.get(text(fields["outcome"])) ?? text(fields["outcome"])}; held ${duration(fields["heldMs"])}, ${lagOf(fields)}`,
    },
  ],
  [
    LogEvent.connectSuperseded,
    {
      kind: "connect-request",
      source: "device",
      summary: (fields) =>
        `A tap here made ${plural(number(fields["requests"]), "Connect request")} moot, up to #${text(fields["revision"])}`,
    },
  ],
  [
    LogEvent.connectLead,
    {
      kind: "connect-state",
      source: "device",
      summary: (fields) =>
        fields["leading"] === true
          ? "This tab now speaks for the browser's device: it takes Connect requests"
          : "Another tab of this browser took over the device's Connect requests",
    },
  ],
  [
    LogEvent.connectLocalQueue,
    {
      kind: "connect-state",
      source: "device",
      summary: (fields) =>
        fields["local"] === true
          ? "Playing the phone's own offline queue: it takes no Connect requests"
          : "Back on the server's queue: it takes Connect requests again",
    },
  ],
  [
    LogEvent.moveUnanswered,
    {
      kind: "connect-move",
      source: "device",
      summary: (fields) =>
        `Moving playback to device ${text(fields["targetDeviceId"])} got no answer, and the app gave up`,
    },
  ],
  [
    LogEvent.jamFollow,
    {
      kind: "jam-state",
      source: "device",
      summary: (fields) => JAM_STATES.get(text(fields["state"])) ?? text(fields["state"]),
    },
  ],
  [
    LogEvent.jamCorrections,
    {
      kind: "jam-corrections",
      source: "device",
      summary: (fields) =>
        `Over ${duration(fields["windowMs"])} in the Jam: ${plural(number(fields["seeks"]), "seek")}, ${plural(number(fields["nudges"]), "rate nudge")}${jamDriftOf(fields)}; ${plural(number(fields["ignoredEvents"]), "ignored player event")}, ${plural(number(fields["droppedClockSamples"]), "dropped clock sample")}, ${plural(number(fields["refusedMoves"]), "refused move")}`,
    },
  ],
  [
    LogEvent.lockScreenIgnored,
    {
      kind: "lock-screen",
      source: "device",
      summary: (fields) =>
        `A lock-screen ${text(fields["press"])} press was ignored: a newer choice came first`,
    },
  ],
  [
    LogEvent.deviceEventsDropped,
    {
      kind: "device-dropped",
      source: "device",
      summary: (fields) =>
        `The device left out ${plural(number(fields["dropped"]), "Connect or Jam event")}, past its limit`,
    },
  ],
];

const RULES = new Map<string, Rule>([
  [
    LogEvent.streamStarted,
    {
      kind: "stream-started",
      source: "server",
      summary: (fields) =>
        `${
          Predicate.isString(fields["streamId"])
            ? `HLS stream started (${text(fields["mode"])})`
            : `Direct play (${text(fields["mode"])})`
        }${streamVideoOf(fields)}`,
    },
  ],
  [
    LogEvent.streamMoved,
    {
      kind: "stream-moved",
      source: "server",
      summary: (fields) =>
        `Encoder restarted at ${position(fields["fromSeconds"])} (generation ${text(fields["generation"])})`,
    },
  ],
  [
    LogEvent.streamReleased,
    {
      kind: "stream-moved",
      source: "server",
      summary: (fields) =>
        `Encoder stopped: ${usage(fields)}; the stream stays and restarts on the next request`,
    },
  ],
  [
    LogEvent.streamYielded,
    {
      kind: "stream-moved",
      source: "server",
      summary: () =>
        "Encoder stopped: a household stream took its slot; the stream stays and restarts on the next request",
    },
  ],
  [
    LogEvent.streamResumed,
    {
      kind: "stream-moved",
      source: "server",
      summary: (fields) =>
        `Encoder restarted at ${position(fields["fromSeconds"])} (generation ${text(fields["generation"])}) after ${age(fields["releasedForMs"])} stopped`,
    },
  ],
  [
    LogEvent.resumeRefused,
    {
      kind: "stream-moved",
      source: "server",
      summary: (fields) =>
        `Encoder not restarted for segment ${text(fields["segment"])}: ${REFUSALS.get(text(fields["reason"]))?.(fields) ?? text(fields["reason"])}; the stream closes and the player negotiates again`,
    },
  ],
  [
    LogEvent.streamEnded,
    {
      kind: "stream-ended",
      source: "server",
      summary: (fields) => {
        const reason = text(fields["reason"]);
        const why = END_REASON_TEXTS.get(reason);
        const used = Predicate.isString(fields["liveness"]) ? ` (${usage(fields)})` : "";

        return `Stream ended: ${reason}${why === undefined ? "" : `, ${why}`}${used}`;
      },
    },
  ],
  [
    LogEvent.modeChanged,
    {
      kind: "mode-changed",
      source: "server",
      summary: (fields) => {
        const output = videoOf(fields["outputVideo"]);
        const [from, to] = [text(fields["from"]), text(fields["to"])];
        const change = from === to ? `Changed picture in ${to}` : `Switched from ${from} to ${to}`;

        return `${change}: ${text(fields["reason"])}${output === undefined ? "" : `, now ${output}`}`;
      },
    },
  ],
  [
    LogEvent.encoderFailed,
    {
      kind: "encoder-failed",
      source: "server",
      summary: (fields) => `Encoder failed in ${text(fields["mode"])}`,
    },
  ],
  [
    LogEvent.slowSegment,
    {
      kind: "slow-segment",
      source: "server",
      summary: (fields) =>
        `Segment ${text(fields["segment"])} took ${duration(fields["elapsedMs"])}: encoder ${duration(fields["encoderWaitMs"])}, disk ${duration(fields["diskReadMs"])}, network ${duration(fields["networkWriteMs"])}${fields["completed"] === false ? ", cut off by the player" : ""}`,
    },
  ],
  [
    LogEvent.requestFailed,
    {
      kind: "request-failed",
      source: "server",
      summary: (fields) =>
        `${text(fields["route"])} request failed with ${text(fields["status"])}${Predicate.isString(fields["error"]) ? `: ${fields["error"]}` : ""}`,
    },
  ],
  [
    LogEvent.playerAttached,
    {
      kind: "player-attached",
      source: "player",
      summary: (fields) =>
        `Player attached: ${text(fields["engine"])} on ${text(fields["platform"])}${deviceModelOf(fields)}, ${text(fields["mode"])}${audioOf(fields)}`,
    },
  ],
  [
    LogEvent.startupEnded,
    {
      kind: "startup",
      source: "player",
      summary: (fields) => {
        const ending = STARTUP_ENDINGS.get(text(fields["endedBy"]));

        return `${
          ending === undefined
            ? `Started playing after ${duration(fields["startupMs"])}`
            : `Waited ${duration(fields["startupMs"])} to start, then ${ending}`
        }${stagesOf(fields)}`;
      },
    },
  ],
  [
    LogEvent.bufferingStarted,
    {
      kind: "buffering-started",
      source: "player",
      summary: (fields) =>
        `Buffering at ${position(fields["positionSeconds"])}${Predicate.isNumber(fields["bufferedAheadSeconds"]) ? ` with ${fields["bufferedAheadSeconds"].toFixed(1)} s buffered ahead` : ""}`,
    },
  ],
  [
    LogEvent.bufferingEnded,
    {
      kind: "buffering-ended",
      source: "player",
      summary: (fields) =>
        `Stalled ${duration(fields["stalledMs"])}, then ${STALL_ENDINGS.get(text(fields["endedBy"])) ?? "playing again"}`,
    },
  ],
  [
    LogEvent.playerError,
    {
      kind: "player-error",
      source: "player",
      summary: (fields) =>
        `${text(fields["errorSource"])} ${fields["fatal"] === true ? "fatal " : ""}error ${text(fields["kind"])}${Predicate.isNumber(fields["status"]) ? ` (HTTP ${text(fields["status"])})` : ""}: ${text(fields["detail"])}`,
    },
  ],
  [
    LogEvent.droppedFrames,
    {
      kind: "dropped-frames",
      source: "player",
      summary: (fields) =>
        `Dropped ${text(fields["dropped"])} of ${text(fields["decoded"])} frames`,
    },
  ],
  [
    LogEvent.fragmentLoaded,
    {
      kind: "slow-fragment",
      source: "player",
      keep: (fields) => number(fields["elapsedMs"]) >= SLOW_MS,
      summary: (fields) =>
        `Segment ${text(fields["segment"])} loaded in ${duration(fields["elapsedMs"])}, first byte after ${duration(fields["firstByteMs"])}`,
    },
  ],
  [
    LogEvent.recovery,
    {
      kind: "recovery",
      source: "player",
      summary: (fields) => `Recovery: ${text(fields["action"])} (${text(fields["reason"])})`,
    },
  ],
  [
    LogEvent.viewerActed,
    {
      kind: "viewer-acted",
      source: "player",
      summary: viewerActedSummary,
    },
  ],
  [
    LogEvent.ticketRenewal,
    {
      kind: "ticket-renewal",
      source: "player",
      summary: (fields) => {
        const why = RENEWAL_TRIGGERS.get(text(fields["trigger"])) ?? text(fields["trigger"]);

        if (fields["renewed"] === true) return `Renewed the stream's ticket: ${why}`;

        return fields["abandoned"] === true
          ? `Was renewing the stream's ticket (${why}) when the start ended`
          : `Could not renew the stream's ticket (${why})`;
      },
    },
  ],
  [
    LogEvent.unplayable,
    {
      kind: "unplayable",
      source: "player",
      summary: (fields) =>
        `Gave up on the song: ${UNPLAYABLE_REASONS.get(text(fields["reason"])) ?? text(fields["reason"])}`,
    },
  ],
  [
    LogEvent.eventsDropped,
    {
      kind: "events-dropped",
      source: "player",
      summary: (fields) =>
        `Left out ${plural(number(fields["dropped"]), "event")} of this start${fields["earlierStarts"] === true ? " or earlier ones" : ""}, past the player's limits`,
    },
  ],
  [
    LogEvent.musicStream,
    {
      kind: "stream-started",
      source: "server",
      summary: (fields) =>
        `Stream requested: ${text(fields["profile"])}${startAt(fields)}${Predicate.isString(fields["range"]) ? ` (${fields["range"]})` : ""}`,
    },
  ],
  [
    LogEvent.musicTranscodeFailed,
    {
      kind: "request-failed",
      source: "server",
      summary: (fields) => `Transcode to ${text(fields["profile"])} failed; answered 502`,
    },
  ],
  [
    LogEvent.musicLiveFailed,
    {
      kind: "request-failed",
      source: "server",
      summary: (fields) =>
        `Transcode to ${text(fields["profile"])} failed mid-stream; the stream broke off`,
    },
  ],
  [
    LogEvent.musicTranscodeFallback,
    {
      kind: "mode-changed",
      source: "server",
      summary: (fields) =>
        `Transcode to ${text(fields["profile"])} failed; served the original instead`,
    },
  ],
  [LogEvent.musicOffsetRunsBusy, unserved("too many seeks are transcoding (503)")],
  [LogEvent.musicCatalogUnavailable, unserved("the music catalog did not answer (503)")],
  [LogEvent.musicFileMissing, unserved("the song's file is missing (404)")],
  [LogEvent.musicFileUnreadable, unserved("the song's file could not be read (500)")],
  [LogEvent.musicOutsideLibrary, unserved("the song's file is outside its library (404)")],
  ...DEVICE_RULES,
]);

const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  "sessionId",
  "playbackId",
  "startId",
  "app",
  "userId",
  "source",
  "occurredAt",
  "streamId",
]);

const occurredAt = (record: LogRecord): Option.Option<number> => {
  const reported = record.annotations["occurredAt"];
  const time = Date.parse(Predicate.isString(reported) ? reported : record.timestamp);

  return Number.isNaN(time) ? Option.none() : Option.some(time);
};

/** A record's event name: its message, or the first part of one logged with its error. */
const messageOf = (record: LogRecord): string => {
  const { message } = record;
  const first: unknown = Array.isArray(message) ? message[0] : message;

  return Predicate.isString(first) ? first : "";
};

const entryOf = (record: LogRecord, sessionId: PlaybackSessionId): Option.Option<TimelineEntry> => {
  const rule = RULES.get(messageOf(record));
  const fields = record.annotations;
  // A device's line names the playback loaded on it then, not a session of its own.
  const named = fields["sessionId"] ?? fields["playbackId"];

  if (rule === undefined || (rule.keep !== undefined && !rule.keep(fields))) return Option.none();

  return Option.map(occurredAt(record), (at) => ({
    at: EpochMillis.make(at),
    sessionId: Predicate.isString(named) ? PlaybackSessionId.make(named) : sessionId,
    source: rule.source,
    kind: rule.kind,
    level: record.level,
    streamId: Predicate.isString(fields["streamId"]) ? fields["streamId"] : null,
    summary: rule.summary(fields),
    details: Object.fromEntries(
      Object.entries(fields).filter(([key]) => !IDENTITY_FIELDS.has(key)),
    ),
  }));
};

const countOf = (entries: ReadonlyArray<TimelineEntry>, kind: TimelineKind): number =>
  entries.filter((entry) => entry.kind === kind).length;

const sumOf = (entries: ReadonlyArray<TimelineEntry>, kind: TimelineKind, field: string): number =>
  entries
    .filter((entry) => entry.kind === kind)
    .reduce((total, entry) => total + number(entry.details[field]), 0);

const STREAM_KINDS: ReadonlySet<TimelineKind> = new Set([
  "stream-started",
  "stream-ended",
  "encoder-failed",
]);

const streamsOf = (entries: ReadonlyArray<TimelineEntry>): number =>
  entries.filter((entry) => entry.kind === "stream-started" && entry.streamId === null).length +
  new Set(
    entries.flatMap((entry) =>
      STREAM_KINDS.has(entry.kind) && entry.streamId !== null ? [entry.streamId] : [],
    ),
  ).size;

const startsMissing = (entries: ReadonlyArray<TimelineEntry>): ReadonlySet<string> => {
  const started = new Set(
    entries.flatMap((entry) => (entry.kind === "stream-started" ? [entry.streamId] : [])),
  );

  return new Set(
    entries.flatMap((entry) =>
      STREAM_KINDS.has(entry.kind) && entry.streamId !== null && !started.has(entry.streamId)
        ? [entry.streamId]
        : [],
    ),
  );
};

const countsOf = (entries: ReadonlyArray<TimelineEntry>): DiagnosticsCounts => ({
  streams: streamsOf(entries),
  stalls: countOf(entries, "buffering-started"),
  stalledMs: sumOf(entries, "buffering-ended", "stalledMs"),
  slowSegments: countOf(entries, "slow-segment"),
  failedRequests: countOf(entries, "request-failed"),
  playerErrors: countOf(entries, "player-error"),
  recoveries: countOf(entries, "recovery"),
  slowFragments: countOf(entries, "slow-fragment"),
  droppedFrames: sumOf(entries, "dropped-frames", "dropped"),
});

const isPlatform = (value: Schema.Json | undefined): value is ClientPlatform =>
  value === "web" || value === "ios" || value === "tvos";

const isApplePlatform = (platform: ClientPlatform | null): boolean =>
  platform === "ios" || platform === "tvos";

const platformOf = (records: ReadonlyArray<LogRecord>): ClientPlatform | null =>
  records.map((record) => record.annotations["platform"]).find(isPlatform) ?? null;

const TRUNCATED =
  "Only the latest records fit in one timeline; earlier events of this session are left out.";

const infoDropped = (logLevel: LogLevel.LogLevel, lost: string): string =>
  `The media service logs at ${logLevel.toUpperCase()} and above (LOG_LEVEL=${logLevel.toLowerCase()}), so it keeps no INFO records: ${lost} are missing. Set LOG_LEVEL=info to keep them.`;

/** What a song's timeline does not hold, as `missingEvidence` says it of a movie's. */
const missingOfSong = (
  entries: ReadonlyArray<TimelineEntry>,
  { fromPlayer, truncated, logLevel }: Pick<Keeping, "fromPlayer" | "truncated" | "logLevel">,
): ReadonlyArray<string> => {
  const dropsInfo = LogLevel.isGreaterThan(logLevel, "Info");
  const dropped = sumOf(entries, "events-dropped", "dropped");

  return [
    ...(truncated ? [TRUNCATED] : []),
    ...(dropsInfo
      ? [
          infoDropped(
            logLevel,
            "stream requests, startups, the start of each stall, stalls under a second, and ticket renewals",
          ),
        ]
      : []),
    ...(dropsInfo || countOf(entries, "stream-started") > 0
      ? []
      : [
          "The media service logged no stream request for this start: it began before the oldest log file (LOG_RETENTION_DAYS), or its stream never reached this media service.",
        ]),
    ...(fromPlayer || dropsInfo
      ? []
      : [
          "The player reported nothing for this start: it played without a wait, a stall, or an error, as a song that follows another without a gap does, or its reports were lost on the way.",
        ]),
    ...(countOf(entries, "buffering-started") > 0
      ? ["Stalls do not say how much was buffered: music players do not report it."]
      : []),
    ...(dropped > 0
      ? [
          `The player left out ${plural(dropped, "event")} past what it reports for one start or in one minute.`,
        ]
      : []),
  ];
};

/** Why a song's timeline has no drift: there is no picture. */
const SONG_DRIFT: Drift = {
  status: "not-measured",
  reason: "A song has no picture, so there is no audio/video drift to measure.",
};

/** The app whose playback `records` show: music when any names it, as music's records all do. */
const appOf = (records: ReadonlyArray<LogRecord>): PlaybackApp =>
  records.some((record) => record.annotations["app"] === "music") ? "music" : "movies";

interface Keeping {
  readonly fromPlayer: boolean;
  readonly unplacedLoads: number;
  readonly truncated: boolean;
  readonly logLevel: LogLevel.LogLevel;
  readonly suppressedFailures: number;
}

const missingEvidence = (
  entries: ReadonlyArray<TimelineEntry>,
  platform: ClientPlatform | null,
  { fromPlayer, unplacedLoads, truncated, logLevel, suppressedFailures }: Keeping,
): ReadonlyArray<string> => {
  const dropsInfo = LogLevel.isGreaterThan(logLevel, "Info");

  const engines = new Set(
    entries.flatMap((entry) =>
      entry.kind === "player-attached" ? [text(entry.details["engine"])] : [],
    ),
  );

  const direct = entries.some(
    (entry) => entry.kind === "stream-started" && entry.streamId === null,
  );

  return [
    ...(truncated ? [TRUNCATED] : []),
    ...(dropsInfo
      ? [
          infoDropped(
            logLevel,
            "stream starts, player attaches, startups, viewer actions, the start of each stall, and stalls under a second",
          ),
        ]
      : []),
    ...(suppressedFailures > 0
      ? [
          `${String(suppressedFailures)} more failed requests were counted, not logged one by one: the session went past its budget of failure records.`,
        ]
      : []),
    ...(dropsInfo || streamsOf(entries) > 0
      ? []
      : [
          "No stream started in the retained logs: the session began before the oldest log file (LOG_RETENTION_DAYS) or never reached this media service.",
        ]),
    ...(dropsInfo || truncated
      ? []
      : [...startsMissing(entries)].map(
          (streamId) => `The retained logs have no start for stream ${streamId}.`,
        )),
    ...(fromPlayer || dropsInfo
      ? []
      : [
          "The player sent no diagnostics: a player that does not report them (mpv or VLC through lar movies stream), or events lost on the way. Stalls and player errors are unknown.",
        ]),
    ...(direct
      ? ["Direct play serves byte ranges, which are not timed; only failed requests show."]
      : []),
    ...(fromPlayer && !engines.has("hls.js")
      ? ["Segment load times come from hls.js only; this player does not report them."]
      : []),
    ...(isApplePlatform(platform) ? ["Dropped frames: AVPlayer does not report them."] : []),
    ...(unplacedLoads > 0
      ? [
          `The player reported ${plural(unplacedLoads, "segment load")} during startup but no startup that ended, so they are not shown.`,
        ]
      : []),
  ];
};

interface SegmentLoad {
  readonly index: number;
  readonly segment: number;
  readonly elapsedMs: number;
  readonly firstByteMs: number;
  readonly bytes: number;
}

interface StartupLoad {
  readonly at: number;
  readonly streamId: string | null;
  readonly load: SegmentLoad;
}

const finite = (value: Schema.Json | undefined): value is number =>
  Predicate.isNumber(value) && Number.isFinite(value);

const driftWindowsOf = (records: ReadonlyArray<LogRecord>): ReadonlyArray<DriftSummary> =>
  records.flatMap((record) => {
    const { samples, medianMs, worstMs } = record.annotations;

    return messageOf(record) === LogEvent.driftSampled &&
      finite(samples) &&
      finite(medianMs) &&
      finite(worstMs)
      ? [{ samples, medianMs, worstMs }]
      : [];
  });

const driftOf = (
  windows: ReadonlyArray<DriftSummary>,
  platform: ClientPlatform | null,
  fromPlayer: boolean,
  logLevel: LogLevel.LogLevel,
): Drift => {
  const [first, ...rest] = windows;

  if (first !== undefined) {
    return {
      status: "measured",
      method: "video-frame-vs-media-clock",
      samples: windows.reduce((total, window) => total + window.samples, 0),
      medianMs: medianOf([first.medianMs, ...rest.map((window) => window.medianMs)]),
      worstMs: summarizeDrift([first.worstMs, ...rest.map((window) => window.worstMs)]).worstMs,
    };
  }

  const reason = isApplePlatform(platform)
    ? "AVPlayer through expo-video exposes neither the times of the frames it shows nor its audio clock, so Apple apps cannot measure audio/video drift."
    : LogLevel.isGreaterThan(logLevel, "Info")
      ? `The media service logs at ${logLevel.toUpperCase()} and above (LOG_LEVEL=${logLevel.toLowerCase()}), so it keeps no drift samples, which are INFO records.`
      : fromPlayer
        ? "The browser sent no drift samples: it lacks requestVideoFrameCallback, it never played for 10 s, or the web app predates drift sampling."
        : "The player sent no diagnostics, so drift is not measured. Stalls, dropped frames, encoder restarts, and stream changes around the time it was noticed are the evidence available.";

  return { status: "not-measured", reason };
};

const startupLoadsOf = (records: ReadonlyArray<LogRecord>): ReadonlyArray<StartupLoad> =>
  records
    .flatMap((record) => {
      const { index, segment, elapsedMs, firstByteMs, bytes, startup, streamId } =
        record.annotations;

      return messageOf(record) === LogEvent.fragmentLoaded && startup === true && finite(index)
        ? Option.toArray(occurredAt(record)).map((at) => ({
            at,
            streamId: Predicate.isString(streamId) ? streamId : null,
            load: {
              index,
              segment: number(segment),
              elapsedMs: number(elapsedMs),
              firstByteMs: number(firstByteMs),
              bytes: number(bytes),
            },
          }))
        : [];
    })
    .toSorted((left, right) => left.load.index - right.load.index);

const loadsSummary = (loads: ReadonlyArray<SegmentLoad>): string => {
  const [first, ...rest] = loads;

  if (first === undefined) return "";

  const slowest = rest.reduce(
    (worst, load) => (load.elapsedMs > worst.elapsedMs ? load : worst),
    first,
  );

  const median = medianOf([first.elapsedMs, ...rest.map((load) => load.elapsedMs)]);

  return `; first ${plural(loads.length, "segment load")}: median ${duration(median)}, slowest ${duration(slowest.elapsedMs)} (segment ${String(slowest.segment)})`;
};

interface PlacedLoads {
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly placed: boolean;
}

/**
 * Puts the session's first segment loads on its first startup entry, so `startup` stays one entry
 * per startup: only loads of that entry's stream up to when it ended, since a player that seeks or
 * changes stream before its numbering stops loads segments that are no part of the startup.
 * `placed` is false when there is no startup entry to hold them.
 */
const withStartupLoads = (
  entries: ReadonlyArray<TimelineEntry>,
  startupLoads: ReadonlyArray<StartupLoad>,
): PlacedLoads => {
  const at = entries.findIndex((entry) => entry.kind === "startup");
  const startup = entries[at];

  if (startup === undefined) return { entries, placed: startupLoads.length === 0 };

  const loads = startupLoads.flatMap((each) =>
    each.streamId === startup.streamId && each.at <= startup.at ? [each.load] : [],
  );

  if (loads.length === 0) return { entries, placed: true };

  return {
    entries: entries.with(at, {
      at: startup.at,
      sessionId: startup.sessionId,
      source: startup.source,
      kind: startup.kind,
      level: startup.level,
      streamId: startup.streamId,
      summary: `${startup.summary}${loadsSummary(loads)}`,
      details: {
        ...startup.details,
        segmentLoads: loads.map(({ index, segment, elapsedMs, firstByteMs, bytes }) => ({
          index,
          segment,
          elapsedMs,
          firstByteMs,
          bytes,
        })),
      },
    }),
    placed: true,
  };
};

/** Oldest first, and what the viewer did before what it caused in the same millisecond. */
const inOrder = (left: TimelineEntry, right: TimelineEntry): number =>
  left.at - right.at ||
  Number(right.kind === "viewer-acted") - Number(left.kind === "viewer-acted");

/**
 * The timeline of session `sessionId` from its records, oldest first; none when no record names a
 * playback event. A song's records may name each playback its start went on with, and each entry
 * keeps the one its record names. `truncated` says the records are only the latest of more, and
 * `logLevel` is the least severe level the service logs, which decides what the records can hold.
 */
export const timelineOf = (
  sessionId: PlaybackSessionId,
  records: ReadonlyArray<LogRecord>,
  truncated: boolean,
  logLevel: LogLevel.LogLevel = "Info",
): Option.Option<PlaybackDiagnostics> => {
  const loads = startupLoadsOf(records);

  const { entries, placed } = withStartupLoads(
    records.flatMap((record) => Option.toArray(entryOf(record, sessionId))).toSorted(inOrder),
    loads,
  );

  const first = entries[0];
  const last = entries.at(-1);

  if (first === undefined || last === undefined) return Option.none();
  const app = appOf(records);
  const platform = platformOf(records);
  const windows = driftWindowsOf(records);
  const fromPlayer = windows.length > 0 || entries.some((entry) => entry.source === "player");

  return Option.some({
    sessionId,
    app,
    firstSeenAt: first.at,
    lastSeenAt: last.at,
    platform,
    counts: countsOf(entries),
    drift: app === "music" ? SONG_DRIFT : driftOf(windows, platform, fromPlayer, logLevel),
    missing:
      app === "music"
        ? missingOfSong(entries, { fromPlayer, truncated, logLevel })
        : missingEvidence(entries, platform, {
            fromPlayer,
            unplacedLoads: placed ? 0 : loads.length,
            truncated,
            logLevel,
            suppressedFailures: records
              .filter((record) => messageOf(record) === LogEvent.requestFailuresSuppressed)
              .reduce((total, record) => total + number(record.annotations["failures"]), 0),
          }),
    truncated,
    entries,
  });
};

/**
 * The decisions devices reported in `records` (`DeviceObservation`), oldest first; records of
 * anything else are left out.
 */
export const deviceEntriesOf = (records: ReadonlyArray<LogRecord>): ReadonlyArray<DeviceEntry> =>
  records
    .flatMap((record): ReadonlyArray<DeviceEntry> => {
      const rule = RULES.get(messageOf(record));
      const fields = record.annotations;
      const at = occurredAt(record);
      const platform = fields["platform"];

      if (rule?.source !== "device" || Option.isNone(at) || !isPlatform(platform)) return [];

      return [
        {
          at: EpochMillis.make(at.value),
          deviceId: Predicate.isString(fields["deviceId"]) ? fields["deviceId"] : null,
          platform,
          playbackId: Predicate.isString(fields["playbackId"])
            ? PlaybackSessionId.make(fields["playbackId"])
            : null,
          kind: rule.kind,
          level: record.level,
          summary: rule.summary(fields),
          details: Object.fromEntries(
            Object.entries(fields).filter(
              ([key]) => !IDENTITY_FIELDS.has(key) && key !== "deviceId" && key !== "platform",
            ),
          ),
        },
      ];
    })
    .toSorted((left, right) => left.at - right.at);

/** The accounts `records` name, from their `userId` annotations. */
export const ownersOf = (records: ReadonlyArray<LogRecord>): ReadonlySet<string> =>
  new Set(
    records.flatMap((record) => {
      const userId = record.annotations["userId"];

      return Predicate.isString(userId) ? [userId] : [];
    }),
  );

/** The playback sessions `records` mention, most recently seen first. */
export const sessionsOf = (records: ReadonlyArray<LogRecord>): ReadonlyArray<DiagnosedSession> => {
  const sessions = new Map<string, DiagnosedSession>();

  for (const record of records) {
    const sessionId = record.annotations["sessionId"];
    const at = occurredAt(record);

    if (!Predicate.isString(sessionId) || Option.isNone(at)) continue;
    const userId = record.annotations["userId"];
    const platform = record.annotations["platform"];
    const seen = sessions.get(sessionId);
    const warning = atLeast(record.level, "WARN") ? 1 : 0;

    sessions.set(sessionId, {
      sessionId: PlaybackSessionId.make(sessionId),
      userId: seen?.userId ?? (Predicate.isString(userId) ? UserId.make(userId) : null),
      firstSeenAt: EpochMillis.make(Math.min(seen?.firstSeenAt ?? at.value, at.value)),
      lastSeenAt: EpochMillis.make(Math.max(seen?.lastSeenAt ?? at.value, at.value)),
      platform: seen?.platform ?? (isPlatform(platform) ? platform : null),
      warnings: (seen?.warnings ?? 0) + warning,
    });
  }

  return [...sessions.values()].toSorted((left, right) => right.lastSeenAt - left.lastSeenAt);
};
