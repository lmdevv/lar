/**
 * The music player's diagnostics reports: what happened to each start of a song, sent to the media
 * service the song streams from, in batches, each under its playback's own ticket.
 *
 * The controller decides what happened, as plain observations; this module only sends them. It
 * never blocks or breaks playback: `report` queues and returns. It caps what one start of a song
 * and one minute send and says how many events it left out, losing a count it finds no room for
 * before the page goes away, and loses a batch the service does not take rather than send it again.
 */
import {
  type ClientDiagnosticEvent,
  type ClientDiagnosticsRequest,
  type ClientPlatform,
  MAX_CLIENT_EVENTS,
  MusicPlaybackId,
  PlayerObservation,
} from "@lar-media/contracts/diagnostics";
import type { MusicStreamProfile } from "@lar-media/contracts/music-playback";
import { TICKET_PARAM } from "@lar-media/contracts/ticket";
import { PlayerDiagnostics } from "@lar-media/sdk/effect";
import { Duration, Effect, Option, Predicate, Redacted, Schema } from "effect";

import type { EngineErrorReason, EngineName } from "./engine";
import { mediaBaseUrl } from "./media-health";

/** A wait to hear the start of a song that plays: its first sound, or sound again after a stall. */
export interface StartWait {
  readonly kind: "startup" | "stall";
  /** When it began, in milliseconds on the monotonic clock. */
  readonly since: number;
  /** When the start's ticket answered during its startup, on the same clock; null until then. */
  readonly ticketAt: number | null;
  /**
   * The playback the wait's end is reported to: the start's playback as it began, then each later
   * playback of the start once its ticket answers; null while the start has none.
   */
  readonly target: ReportedPlayback | null;
}

/** How a wait ended: the song played, the listener paused, or the start ended first. */
export type WaitEndedBy = Extract<PlayerObservation, { readonly _tag: "StartupEnded" }>["endedBy"];

const secondsAt = (positionMs: number): number =>
  Number.isFinite(positionMs) ? Math.max(0, positionMs / 1000) : 0;

/** `wait` ended as `endedBy` at `now` on its clock, with the song at `positionMs`. */
export const waitEnded = (
  wait: StartWait,
  now: number,
  positionMs: number,
  endedBy: WaitEndedBy,
): PlayerObservation => {
  const durationMs = Math.max(0, Math.round(now - wait.since));
  const positionSeconds = secondsAt(positionMs);

  if (wait.kind === "stall") {
    return PlayerObservation.cases.BufferingEnded.make({ positionSeconds, durationMs, endedBy });
  }

  return wait.ticketAt === null
    ? PlayerObservation.cases.StartupEnded.make({ positionSeconds, durationMs, endedBy })
    : PlayerObservation.cases.StartupEnded.make({
        positionSeconds,
        durationMs,
        endedBy,
        stages: { negotiatedMs: Math.max(0, Math.round(wait.ticketAt - wait.since)) },
      });
};

/** Playback stopped to wait at `positionMs` while the listener wanted it to play. */
export const stallStarted = (positionMs: number): PlayerObservation =>
  PlayerObservation.cases.BufferingStarted.make({ positionSeconds: secondsAt(positionMs) });

/**
 * `engine` took a stream at `profile`: the original as it is, or a transcode, with the device's
 * hardware identifier when recognized.
 */
export const attached = (
  profile: MusicStreamProfile,
  engine: EngineName,
  deviceModel?: string | null,
): PlayerObservation =>
  PlayerObservation.cases.Attached.make({
    mode: profile === "original" ? "direct" : "audio-transcode",
    engine,
    ...PlayerDiagnostics.deviceModelField(deviceModel),
  });

/** Text that names a URL, which an engine's message may carry and a report leaves out. */
const URL_TEXT = /[a-z][a-z0-9+.-]*:\/\/\S+/giu;

const MAX_DETAIL = 300;

/** `engine` failed for `reason`, as its `message` says, without any URL in it. */
export const engineFailed = (
  engine: EngineName,
  reason: EngineErrorReason,
  message: string,
): PlayerObservation =>
  PlayerObservation.cases.PlayerError.make({
    source: engine,
    kind: reason,
    detail: message.replace(URL_TEXT, "<url>").slice(0, MAX_DETAIL),
    fatal: true,
  });

/** The playback an event happened in, and the start of the song it is part of. */
export interface ReportedPlayback {
  /** The stream's URL, which names its media service and carries its ticket. */
  readonly streamUrl: string;
  /** The playback its ticket signs (`music.play.start`'s `playbackId`). */
  readonly playbackId: string;
  /** The start's first playback: `playbackId` itself for the first. */
  readonly startId: string;
}

/** Where the controller sends what it saw. */
export interface PlaybackReports {
  /** Notes `observation` as happening now in `playback`. Never blocks, throws, or fails. */
  readonly report: (playback: ReportedPlayback, observation: PlayerObservation) => void;
}

/** The reports as their host holds them: it sends what is queued as its page or app goes away. */
export interface PlaybackReporter extends PlaybackReports {
  /** Sends what is queued now, and the counts held for it that the limits have room for. */
  readonly flush: () => void;
  /** Flushes and reports nothing more. */
  readonly close: () => void;
}

/** Sends one batch to the media service at `mediaBaseUrl`; a rejection loses the batch. */
export type SendBatch = (mediaBaseUrl: string, request: ClientDiagnosticsRequest) => Promise<void>;

/** What the reports send through, and when. */
export interface ReporterOptions {
  readonly platform: ClientPlatform;
  /** Milliseconds since the Unix epoch. */
  readonly now: () => number;
  /** Sends one batch; through the SDK's `postClientEvents` by default. */
  readonly send?: SendBatch;
  /** Runs `run` once after `ms`, and answers how to cancel it; `setTimeout` by default. */
  readonly schedule?: (run: () => void, ms: number) => () => void;
}

/** How much the reports send, and how soon. */
export const REPORT_LIMITS = {
  /** Lines one start of a song sends, the counts of what it left out included. */
  perStart: 30,
  /** Lines a player sends in any 60 s, the counts of what it left out included. */
  perMinute: 60,
  /** How long an event waits for the batch it goes out with. */
  flushMs: 10_000,
  /** How long one batch may take before it is given up. */
  sendMs: 10_000,
  /** The oldest event the media service takes, in milliseconds. */
  maxAgeMs: 600_000,
  /** Starts whose lines the reports keep counting; one forgotten after this many counts from 0. */
  trackedStarts: 200,
} as const;

const MINUTE_MS = 60_000;

const decodeStartId = Schema.decodeUnknownOption(MusicPlaybackId);

const isCount = Predicate.isTagged("EventsDropped");

interface Pending {
  readonly playback: ReportedPlayback;
  readonly observation: PlayerObservation;
  readonly at: number;
}

/** Events a start left out and has not counted yet, whose count goes under `playback`. */
interface Dropped {
  readonly playback: ReportedPlayback;
  readonly count: number;
}

/**
 * The kinds of line a report sends. An event leaves its start's last line for the start's count,
 * and every line but the overflow count leaves the minute's next line for the overflow count while
 * it waits.
 */
type LineKind = "event" | "count" | "overflow";

const sendThroughSdk: SendBatch = (base, request) =>
  Effect.runPromise(
    PlayerDiagnostics.postClientEvents(base, request, true).pipe(
      Effect.timeout(Duration.millis(REPORT_LIMITS.sendMs)),
      Effect.ignore,
    ),
  );

/** Runs `run` once after `ms` with `setTimeout`, and answers how to cancel it. */
export const scheduleWithTimer = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms);

  return () => {
    clearTimeout(timer);
  };
};

/** How long before `now` an event queued at `at` happened, as the media service reads it. */
const ageOf = (at: number, now: number): number => Math.max(0, Math.round(now - at));

/** The ticket a stream's URL carries, or null for a URL with none, as a copy on the device. */
const ticketOf = (streamUrl: string): string | null => {
  try {
    return new URL(streamUrl).searchParams.get(TICKET_PARAM);
  } catch {
    return null;
  }
};

/** One playback's batches, at most `MAX_CLIENT_EVENTS` events each. */
const batchesOf = (
  events: ReadonlyArray<ClientDiagnosticEvent>,
): ReadonlyArray<ReadonlyArray<ClientDiagnosticEvent>> =>
  Array.from({ length: Math.ceil(events.length / MAX_CLIENT_EVENTS) }, (_, index) =>
    events.slice(index * MAX_CLIENT_EVENTS, (index + 1) * MAX_CLIENT_EVENTS),
  );

/**
 * Reports that go to each stream's media service, as `options` says.
 *
 * Every line counts toward both limits, the counts of what was left out included, and no order of
 * `report`, `flush`, and `close` gets past either: a start sends at most `perStart` lines while the
 * reports keep counting it, and no 60 s holds more than `perMinute`, since a line counts against
 * the minute from when it is queued until 60 s after it is sent. The start being reported holds
 * what it left out and sends the count when a report names another start or the host flushes. A
 * count its start has no line left for, or the minute no room for, joins one overflow count, sent
 * under the latest playback once its start has a line and the minute has room; it says it may hold
 * earlier starts' events. An event still queued once it is older than the media service takes, as
 * after the device slept, joins the overflow count. A count still waiting when the page or app goes
 * away is lost.
 */
export const makePlaybackReporter = (options: ReporterOptions): PlaybackReporter => {
  const send = options.send ?? sendThroughSdk;
  const schedule = options.schedule ?? scheduleWithTimer;
  const sentPerStart = new Map<string, number>();
  /** When each line sent in the last minute went. */
  let sentAt: Array<number> = [];
  let pending: Array<Pending> = [];
  /** The playback the last report named, which carries the overflow count. */
  let latest: ReportedPlayback | null = null;
  let held: Dropped | null = null;
  /** Events left out that no start's count has counted yet. */
  let overflow = 0;
  let cancelFlush: (() => void) | null = null;
  let closed = false;

  const count = (startId: string): void => {
    const before = sentPerStart.get(startId) ?? 0;

    // Moved to the end, so the starts counted longest ago go first.
    sentPerStart.delete(startId);
    sentPerStart.set(startId, before + 1);

    const oldest = sentPerStart.keys().next();

    if (sentPerStart.size > REPORT_LIMITS.trackedStarts && oldest.done !== true) {
      sentPerStart.delete(oldest.value);
    }
  };

  /** Whether `startId` has a line left for a line of `kind`. */
  const startHasRoom = (kind: LineKind, startId: string): boolean =>
    (sentPerStart.get(startId) ?? 0) + (kind === "event" ? 1 : 0) < REPORT_LIMITS.perStart;

  /** Whether the minute at `now` has room for a line of `kind`, the lines still queued counted. */
  const minuteHasRoom = (kind: LineKind, now: number): boolean => {
    sentAt = sentAt.filter((at) => now - at < MINUTE_MS);

    const reserved = kind !== "overflow" && overflow > 0 ? 1 : 0;

    return sentAt.length + pending.length + reserved < REPORT_LIMITS.perMinute;
  };

  /** Queues `observation` as a line of `kind` when its start and the minute have room for it. */
  const take = (
    kind: LineKind,
    playback: ReportedPlayback,
    observation: PlayerObservation,
    now: number,
  ): boolean => {
    if (!startHasRoom(kind, playback.startId) || !minuteHasRoom(kind, now)) return false;
    count(playback.startId);
    pending.push({ playback, observation, at: now });

    return true;
  };

  /** Queues the count of `dropped` on its start's line, or adds it to the overflow count. */
  const countDropped = (dropped: Dropped, now: number): void => {
    const counted = PlayerObservation.cases.EventsDropped.make({ count: dropped.count });

    if (!take("count", dropped.playback, counted, now)) overflow += dropped.count;
  };

  /** Queues the overflow count under the latest playback, when its start and the minute have room. */
  const countOverflow = (now: number): void => {
    if (overflow === 0 || latest === null) return;

    const counted = PlayerObservation.cases.EventsDropped.make({
      count: overflow,
      earlierStarts: true,
    });

    if (take("overflow", latest, counted, now)) overflow = 0;
  };

  const sendGroup = (streamUrl: string, group: ReadonlyArray<Pending>, now: number): void => {
    const base = mediaBaseUrl(streamUrl);
    const ticket = ticketOf(streamUrl);
    const [head] = group;

    if (base === null || ticket === null || head === undefined) return;
    const { playbackId, startId } = head.playback;

    const events = group.map(({ observation, at }): ClientDiagnosticEvent => ({
      ageMs: ageOf(at, now),
      observation,
    }));

    // A later playback of the start names the start's first, which the timeline joins it to.
    const start = startId === playbackId ? Option.none() : decodeStartId(startId);
    const token = Redacted.make(ticket);

    for (const batch of batchesOf(events)) {
      const request: ClientDiagnosticsRequest = Option.match(start, {
        onNone: () => ({ token, platform: options.platform, events: batch }),
        onSome: (id) => ({ token, platform: options.platform, startId: id, events: batch }),
      });

      void send(base, request).catch(() => undefined);
    }
  };

  /** Sends what is queued; `leaving` also counts what the start being reported left out. */
  const flush = (leaving: boolean): void => {
    cancelFlush?.();
    cancelFlush = null;
    const now = options.now();
    // An event older than the media service takes, as one queued while the device slept, goes out
    // only in the overflow count, and a count that old adds what it counted.
    const fresh: Array<Pending> = [];

    for (const each of pending) {
      if (ageOf(each.at, now) <= REPORT_LIMITS.maxAgeMs) fresh.push(each);
      else overflow += isCount(each.observation) ? each.observation.count : 1;
    }

    pending = fresh;

    if (leaving && held !== null) {
      countDropped(held, now);
      held = null;
    }

    countOverflow(now);

    const taken = pending;

    pending = [];
    sentAt = [...sentAt, ...taken.map(() => now)];

    const groups = new Map<string, Array<Pending>>();

    for (const each of taken) {
      const group = groups.get(each.playback.streamUrl);

      if (group === undefined) groups.set(each.playback.streamUrl, [each]);
      else group.push(each);
    }

    for (const [streamUrl, group] of groups) sendGroup(streamUrl, group, now);

    // An overflow count that waits only for the minute to have room goes once it has, which no
    // report may come to start.
    if (overflow > 0 && latest !== null && startHasRoom("overflow", latest.startId)) {
      cancelFlush = schedule(() => flush(false), REPORT_LIMITS.flushMs);
    }
  };

  const report = (playback: ReportedPlayback, observation: PlayerObservation): void => {
    try {
      if (closed) return;
      const now = options.now();

      // A report that names another start ends the one before: its count goes out now.
      if (held !== null && held.playback.startId !== playback.startId) {
        countDropped(held, now);
        held = null;
      }

      latest = playback;

      if (!take("event", playback, observation, now)) {
        held = { playback, count: (held?.count ?? 0) + 1 };
      }

      cancelFlush ??= schedule(() => flush(false), REPORT_LIMITS.flushMs);
    } catch {
      // A report never breaks playback: one that fails is lost.
    }
  };

  const flushSafely = (): void => {
    try {
      flush(true);
    } catch {
      // As a report: a flush that fails loses its batches.
    }
  };

  return {
    report,
    flush: flushSafely,
    close: () => {
      if (closed) return;
      closed = true;
      flushSafely();
    },
  };
};
