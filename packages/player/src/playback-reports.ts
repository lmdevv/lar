/**
 * The music player's diagnostics reports: what happened to each start of a song, sent to the media
 * service the song streams from, in batches, each under its playback's own ticket.
 *
 * The controller decides what happened, as plain observations; this module only sends them. It
 * never blocks or breaks playback: `report` queues and returns. It caps what one start of a song
 * and one minute send, says how many events it left out, and loses a batch the service does not
 * take rather than send it again.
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
import { Duration, Effect, Option, Redacted, Schema } from "effect";

import type { EngineErrorReason, EngineName } from "./engine";
import { mediaBaseUrl } from "./media-health";

/** A wait to hear the start of a song that plays: its first sound, or sound again after a stall. */
export interface StartWait {
  readonly kind: "startup" | "stall";
  /** When it began, in milliseconds on the monotonic clock. */
  readonly since: number;
  /** When the start's ticket answered during its startup, on the same clock; null until then. */
  readonly ticketAt: number | null;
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

/** `engine` took a stream at `profile`: the original as it is, or a transcode. */
export const attached = (profile: MusicStreamProfile, engine: EngineName): PlayerObservation =>
  PlayerObservation.cases.Attached.make({
    mode: profile === "original" ? "direct" : "audio-transcode",
    engine,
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
  /** Sends what is queued now, as a page that is closing must. */
  readonly flush: () => void;
  /** Sends what is queued and reports nothing more. */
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
  /** Lines one start of a song sends, the count of what it left out included. */
  perStart: 30,
  /** Lines a player sends in any one minute, counts of what it left out included. */
  perMinute: 60,
  /** Events waiting to go out at once. */
  pending: MAX_CLIENT_EVENTS,
  /** How long an event waits for the batch it goes out with. */
  flushMs: 10_000,
  /** How long one batch may take before it is given up. */
  sendMs: 10_000,
  /** The oldest event the media service takes, in milliseconds. */
  maxAgeMs: 600_000,
  /** Starts whose sent lines the reports keep counting. */
  trackedStarts: 200,
} as const;

const MINUTE_MS = 60_000;

const decodeStartId = Schema.decodeUnknownOption(MusicPlaybackId);

interface Pending {
  readonly playback: ReportedPlayback;
  readonly observation: PlayerObservation;
  readonly at: number;
}

/** Events left out and not yet counted to the media service, sent under `playback`. */
interface Dropped {
  readonly playback: ReportedPlayback;
  readonly count: number;
}

const sendThroughSdk: SendBatch = (base, request) =>
  Effect.runPromise(
    PlayerDiagnostics.postClientEvents(base, request, true).pipe(
      Effect.timeout(Duration.millis(REPORT_LIMITS.sendMs)),
      Effect.ignore,
    ),
  );

const scheduleWithTimer = (run: () => void, ms: number): (() => void) => {
  const timer = setTimeout(run, ms);

  return () => {
    clearTimeout(timer);
  };
};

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
 * Every line a player sends counts toward its limits, the counts of what it left out included, so
 * an engine stuck in a loop sends a bounded number of lines however long it runs. The start being
 * reported holds what it left out and sends the count once: when a report names another start, or
 * when its host flushes as the page or app goes away. A count that comes due in a minute with no
 * room left joins one overflow count, sent once the minute has room; it says it may hold earlier
 * starts' events.
 */
export const makePlaybackReporter = (options: ReporterOptions): PlaybackReporter => {
  const send = options.send ?? sendThroughSdk;
  const schedule = options.schedule ?? scheduleWithTimer;
  const sentPerStart = new Map<string, number>();
  let pending: Array<Pending> = [];
  let lastMinute: Array<number> = [];
  let current: string | null = null;
  let held: Dropped | null = null;
  let overflow: Dropped | null = null;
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

  /** Whether one more line fits this minute, past the line an overflow count waits for. */
  const roomAt = (now: number): boolean => {
    lastMinute = lastMinute.filter((at) => now - at < MINUTE_MS);

    return lastMinute.length + (overflow === null ? 0 : 1) < REPORT_LIMITS.perMinute;
  };

  /** Queues `observation` as one of the lines the minute and its start allow. */
  const take = (playback: ReportedPlayback, observation: PlayerObservation, now: number): void => {
    count(playback.startId);
    lastMinute.push(now);
    pending.push({ playback, observation, at: now });
  };

  /** Queues the count of `dropped`, or adds it to the overflow when the minute has no room. */
  const countDropped = (dropped: Dropped, now: number, leaving: boolean): void => {
    if (leaving || (roomAt(now) && pending.length < REPORT_LIMITS.pending)) {
      take(
        dropped.playback,
        PlayerObservation.cases.EventsDropped.make({ count: dropped.count }),
        now,
      );
    } else {
      overflow = { playback: dropped.playback, count: (overflow?.count ?? 0) + dropped.count };
    }
  };

  /** Queues the overflow count once the minute has room for it, or as the page goes away. */
  const countOverflow = (now: number, leaving: boolean): void => {
    const waiting = overflow;

    if (waiting === null) return;
    overflow = null;

    if (leaving || roomAt(now)) {
      take(
        waiting.playback,
        PlayerObservation.cases.EventsDropped.make({ count: waiting.count, earlierStarts: true }),
        now,
      );
    } else {
      overflow = waiting;
    }
  };

  const sendGroup = (streamUrl: string, group: ReadonlyArray<Pending>, now: number): void => {
    const base = mediaBaseUrl(streamUrl);
    const ticket = ticketOf(streamUrl);
    const [head] = group;

    if (base === null || ticket === null || head === undefined) return;
    const { playbackId, startId } = head.playback;

    const events = group.flatMap(({ observation, at }): ReadonlyArray<ClientDiagnosticEvent> => {
      const ageMs = Math.max(0, Math.round(now - at));

      return ageMs > REPORT_LIMITS.maxAgeMs ? [] : [{ ageMs, observation }];
    });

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

  /** Sends what is queued; `leaving` also sends every count held, as a page that goes away must. */
  const flush = (leaving: boolean): void => {
    cancelFlush?.();
    cancelFlush = null;
    const now = options.now();

    if (leaving && held !== null) {
      countDropped(held, now, true);
      held = null;
    }

    countOverflow(now, leaving);

    const taken = pending;

    pending = [];

    const groups = new Map<string, Array<Pending>>();

    for (const each of taken) {
      const group = groups.get(each.playback.streamUrl);

      if (group === undefined) groups.set(each.playback.streamUrl, [each]);
      else group.push(each);
    }

    for (const [streamUrl, group] of groups) sendGroup(streamUrl, group, now);

    // An overflow count waits for the minute to have room, which no report may come to start.
    if (overflow !== null) cancelFlush = schedule(() => flush(false), REPORT_LIMITS.flushMs);
  };

  const report = (playback: ReportedPlayback, observation: PlayerObservation): void => {
    try {
      if (closed) return;
      const now = options.now();

      // A report that names another start ends the one before: its count goes out now.
      if (current !== playback.startId) {
        if (held !== null) countDropped(held, now, false);
        held = null;
        current = playback.startId;
      }

      if (
        (sentPerStart.get(playback.startId) ?? 0) + 1 < REPORT_LIMITS.perStart &&
        roomAt(now) &&
        pending.length < REPORT_LIMITS.pending
      ) {
        take(playback, observation, now);
      } else {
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
