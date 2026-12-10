/**
 * A music device's own decisions: what it did with each Connect request, when a tab took or lost
 * its device's requests, how it followed a Jam, a lock-screen press it ignored. They go to the
 * media service as the signed-in session, in batches, each line naming the playback the device had
 * loaded then.
 *
 * The decision code reports and goes on: `report` queues and returns, never blocks or throws, and
 * the reporter keeps no state a decision reads. Each page has its own reporter, which caps what the
 * page sends in a minute and says how many events it left out, losing a count it finds no room for
 * before the page goes away, and loses a batch the service does not take rather than send it again.
 */
import {
  type ClientPlatform,
  DeviceObservation,
  type DeviceEventsRequest,
  MAX_DEVICE_EVENTS,
  MAX_EVENT_AGE_MS,
  MusicPlaybackId,
  type QueuedDeviceEvent,
} from "@lar-media/contracts/diagnostics";
import { Option, Predicate, Schema } from "effect";

import { scheduleWithTimer } from "./playback-reports";

/** Where decision code tells what it decided. */
export interface DeviceReports {
  /** Notes `event` as happening now on this device. Never blocks, throws, or fails. */
  readonly report: (event: DeviceObservation) => void;
}

/** Reports that go nowhere, for a host that sends none. */
export const NO_DEVICE_REPORTS: DeviceReports = { report: () => undefined };

/**
 * `note` as decision code calls it: it returns nothing, and whatever it throws is lost, so a
 * report never changes, delays, or stops the decision that made it. Every report a decision makes
 * goes through one: `tellDevice`, and each of a trail's notes (`ConnectTrail`, `JamTrail`).
 */
export const tap =
  <A extends ReadonlyArray<unknown>>(note: (...args: A) => void) =>
  (...args: A): void => {
    try {
      note(...args);
    } catch {
      // A report never changes a decision: one that fails is lost.
    }
  };

/**
 * Reports the line `build` makes, as a `tap`. Building checks the line against the contract, so
 * one that fails, as one naming an id outside its pattern, is lost here and never spoils a batch.
 */
export const tellDevice = tap((reports: DeviceReports, build: () => DeviceObservation): void => {
  reports.report(build());
});

/** The reports as their host holds them: it sends what is queued as its page or app goes away. */
export interface DeviceReporter extends DeviceReports {
  /** Sends what is queued now, and the count of what was left out when the minute has room. */
  readonly flush: () => void;
  /** Flushes and reports nothing more. */
  readonly close: () => void;
}

/** The song playback a device has loaded: the playback its ticket signs, and its start's first. */
export interface LoadedPlayback {
  readonly playbackId: string;
  readonly startId: string;
}

/**
 * Sends one batch as the signed-in session, answering whether it went or no one is signed in; a
 * rejection loses the batch.
 */
export type SendDeviceBatch = (request: DeviceEventsRequest) => Promise<"sent" | "signed-out">;

/** What the reports send through, and when. */
export interface DeviceReporterOptions {
  readonly platform: ClientPlatform;
  /** Milliseconds since the Unix epoch. */
  readonly now: () => number;
  /** Sends one batch, as `MediaServer.reportDeviceEvents` does. */
  readonly send: SendDeviceBatch;
  /** The song playback loaded on this device now, which a line reported now names; null for none. */
  readonly loaded: () => LoadedPlayback | null;
  /** Runs `run` once after `ms`, and answers how to cancel it; `setTimeout` by default. */
  readonly schedule?: (run: () => void, ms: number) => () => void;
}

/** How much the reports send, and how soon. */
export const DEVICE_REPORT_LIMITS = {
  /**
   * Lines one page sends in any 60 s, the count of what it left out included: each tab of a
   * browser keeps its own minute, as the iOS app does.
   */
  perMinute: 30,
  /** How long an event waits for the batch it goes out with. */
  flushMs: 10_000,
  /** The oldest event the media service takes, in milliseconds. */
  maxAgeMs: MAX_EVENT_AGE_MS,
} as const;

const MINUTE_MS = 60_000;

const decodePlaybackId = Schema.decodeUnknownOption(MusicPlaybackId);

const isCount = Predicate.isTagged("EventsDropped");

interface Pending {
  readonly event: DeviceObservation;
  readonly at: number;
  readonly loaded: LoadedPlayback | null;
}

/** How long before `now` an event queued at `at` happened, as the media service reads it. */
const ageOf = (at: number, now: number): number => Math.max(0, Math.round(now - at));

/** `pending` as the media service takes it, naming its playback when that is a ticket's. */
const queuedOf = ({ event, at, loaded }: Pending, now: number): QueuedDeviceEvent => {
  const ageMs = ageOf(at, now);
  const playbackId = Option.flatMap(Option.fromNullishOr(loaded?.playbackId), decodePlaybackId);
  const startId = Option.flatMap(Option.fromNullishOr(loaded?.startId), decodePlaybackId);

  if (Option.isNone(playbackId)) return { ageMs, event };

  // A later playback of a start names the start's first, which a timeline joins it to.
  return Option.isSome(startId) && startId.value !== playbackId.value
    ? { ageMs, playbackId: playbackId.value, startId: startId.value, event }
    : { ageMs, playbackId: playbackId.value, event };
};

/**
 * Reports a device's decisions as `options` says.
 *
 * Every line counts toward the minute's limit, the count of what was left out included, and no
 * order of `report`, `flush`, and `close` gets past it: no 60 s holds more than `perMinute` lines,
 * since a line counts against the minute from when it is queued until 60 s after it is sent. An
 * event the minute has no room for joins one count of events left out, which waits for the
 * minute's next line, kept for it while it waits, and goes out with the next flush that has room.
 * An event still queued once it is older than the media service takes, as after the device slept,
 * joins the count. A count still waiting when the page or app goes away is lost.
 */
export const makeDeviceReporter = (options: DeviceReporterOptions): DeviceReporter => {
  const schedule = options.schedule ?? scheduleWithTimer;
  /** When each line sent in the last minute went. */
  let sentAt: Array<number> = [];
  let pending: Array<Pending> = [];
  /** Events left out that no line has counted yet. */
  let dropped = 0;
  let cancelFlush: (() => void) | null = null;
  let closed = false;

  /** Whether the minute at `now` has room for an event, or for the count with `count`. */
  const minuteHasRoom = (now: number, count: boolean): boolean => {
    sentAt = sentAt.filter((at) => now - at < MINUTE_MS);

    const kept = !count && dropped > 0 ? 1 : 0;

    return sentAt.length + pending.length + kept < DEVICE_REPORT_LIMITS.perMinute;
  };

  const sendBatches = (events: ReadonlyArray<QueuedDeviceEvent>): void => {
    for (let from = 0; from < events.length; from += MAX_DEVICE_EVENTS) {
      const [head, ...rest] = events.slice(from, from + MAX_DEVICE_EVENTS);

      if (head === undefined) return;

      try {
        void options
          .send({ platform: options.platform, app: "music", events: [head, ...rest] })
          .catch(() => undefined);
      } catch {
        // A batch that fails to go out is lost, as one the media service refuses is.
      }
    }
  };

  const flush = (): void => {
    cancelFlush?.();
    cancelFlush = null;
    const now = options.now();
    // An event older than the media service takes, as one queued while the device slept, goes out
    // only in the count, and a count that old adds what it counted.
    const fresh: Array<Pending> = [];

    for (const each of pending) {
      if (ageOf(each.at, now) <= DEVICE_REPORT_LIMITS.maxAgeMs) fresh.push(each);
      else dropped += isCount(each.event) ? each.event.count : 1;
    }

    pending = fresh;

    if (dropped > 0 && minuteHasRoom(now, true)) {
      pending.push({
        event: DeviceObservation.cases.EventsDropped.make({ count: dropped }),
        at: now,
        loaded: null,
      });
      dropped = 0;
    }

    const taken = pending;

    pending = [];
    sentAt = [...sentAt, ...taken.map(() => now)];
    sendBatches(taken.map((each) => queuedOf(each, now)));

    // A count that waits only for the minute to have room goes once it has, which no report may
    // come to start.
    if (dropped > 0 && !closed) {
      cancelFlush = schedule(flushSafely, DEVICE_REPORT_LIMITS.flushMs);
    }
  };

  function flushSafely(): void {
    try {
      flush();
    } catch {
      // As a report: a flush that fails loses its batches.
    }
  }

  const report = (event: DeviceObservation): void => {
    try {
      if (closed) return;
      const now = options.now();

      if (minuteHasRoom(now, false)) pending.push({ event, at: now, loaded: options.loaded() });
      else dropped += 1;

      cancelFlush ??= schedule(flushSafely, DEVICE_REPORT_LIMITS.flushMs);
    } catch {
      // A report never changes a decision: one that fails is lost.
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
