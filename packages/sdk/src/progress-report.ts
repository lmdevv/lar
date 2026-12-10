import type { ProgressEvent } from "@lar-media/contracts/models/playback";

import type { PlatformSdk } from "./platform/promise";
import { PROGRESS_INTERVAL_MS } from "./playback";
import type { PlayerEvent, PlayerPort } from "./room-sync/player-port";

/** `movies.play.report` of the signed-in person. */
type ReportCall = PlatformSdk["movies"]["play"]["report"];

/** What a report names of the start it belongs to, as `movies.play.start` answered it. */
export interface ReportedStart {
  readonly file: { readonly id: Parameters<ReportCall>[0]["fileId"] };
  readonly playbackId: string;
  readonly startedAt: number;
}

/** Milliseconds on a clock that never jumps or runs backwards. */
export type MonotonicClock = () => number;

const performanceClock: MonotonicClock = () => performance.now();

/** How often the meter reads a playing player between its events: a seek loses at most this. */
const READ_EVERY_MS = 1_000;

/**
 * How much further the picture may move between two readings than the clock says passed: a
 * player's position lands a moment late.
 */
const MOVE_SLACK_MS = 500;

/**
 * How long a playing player's position may stand still before the meter stops waiting for it to
 * move: a cast receiver's moves in steps of about a second, and each step counts in full.
 */
const STEP_WAIT_MS = 3_000;

/** What the meter knows at one reading of the player. */
interface Reading {
  readonly watchedMs: number;
  /** Where the picture was when the count last moved, and when, on the monotonic clock. */
  readonly positionMs: number;
  readonly atMs: number;
  /** Whether the picture was playing then: not paused and not stalled. */
  readonly playing: boolean;
}

const playingNow = (player: PlayerPort): boolean => !player.isPaused() && !player.isBuffering();

const readingOf = (player: PlayerPort, atMs: number, watchedMs: number): Reading => ({
  watchedMs,
  positionMs: player.positionMs(),
  atMs,
  playing: playingNow(player),
});

/**
 * The reading after `last` at `atMs`. While the picture played, what it moved counts as the time
 * it takes at the player's rate, but never more than the clock says passed, give or take
 * `slackMs`: a seek forward counts nothing past where it jumped, a seek back nothing, and a sleep
 * nothing, since the picture stands still through it and a clock that stops in sleep
 * (`performance.now()` on macOS and iOS) cannot let a jump count either. Time paused or stalled
 * counts nothing.
 */
const nextReading = (last: Reading, player: PlayerPort, atMs: number, slackMs: number): Reading => {
  const positionMs = player.positionMs();

  if (!Number.isFinite(positionMs)) return last;

  const playing = playingNow(player);
  const movedMs = positionMs - last.positionMs;
  const elapsedMs = Math.max(0, atMs - last.atMs);

  if (last.playing && playing && movedMs === 0 && elapsedMs < STEP_WAIT_MS) return last;

  const reported = player.playbackRate();
  const rate = reported > 0 ? reported : 1;

  const countedMs = last.playing ? Math.min(Math.max(0, movedMs) / rate, elapsedMs + slackMs) : 0;

  return { watchedMs: last.watchedMs + countedMs, positionMs, atMs, playing };
};

/** How long one start's picture has played on a player, as `meterWatching` counts it. */
export interface WatchMeter {
  /** Milliseconds the picture played since the meter started, counted up to now. */
  readonly watchedMs: () => number;
  /** Stops reading the player; `watchedMs` keeps the count it had. */
  readonly stop: () => void;
}

/**
 * Counts how long `player`'s picture plays from now on, in wall-clock milliseconds: it reads the
 * player at each of its events and every second while it plays. Pauses, stalls, seeks, and a
 * device's sleep add nothing (`nextReading`).
 *
 * @param clock - The monotonic clock to count on; `performance.now()` unless a test gives another.
 */
export const meterWatching = (
  player: PlayerPort,
  clock: MonotonicClock = performanceClock,
): WatchMeter => {
  let reading = readingOf(player, clock(), 0);
  let stopped = false;

  /**
   * Reads the player. A seek or a stall reports where the picture jumped to as it begins, so the
   * picture played no further than the clock says, with no slack.
   */
  const read = (event?: PlayerEvent): void => {
    const slackMs = event === "seeked" || event === "waiting" ? 0 : MOVE_SLACK_MS;

    if (!stopped) reading = nextReading(reading, player, clock(), slackMs);
  };

  const unsubscribe = player.subscribe(read);

  const ticker = setInterval(() => {
    if (reading.playing || playingNow(player)) read();
  }, READ_EVERY_MS);

  return {
    watchedMs: () => {
      read();

      return reading.watchedMs;
    },
    stop: () => {
      read();
      stopped = true;
      unsubscribe();
      clearInterval(ticker);
    },
  };
};

/** The device's offset from UTC now, in minutes east of it; UTC itself is 0, never -0. */
const utcOffsetMinutes = (): number => -new Date().getTimezoneOffset() || 0;

/** One viewing of a download, as `movies.play.reportOffline` takes it. */
export type OfflineViewing = NonNullable<
  Parameters<PlatformSdk["movies"]["play"]["reportOffline"]>[0]["viewing"]
>;

/** One viewing of a download on a player, as `meterViewing` follows it. */
export interface ViewingMeter {
  /** The viewing up to now. */
  readonly viewing: () => OfflineViewing;
  /** Stops reading the player; `viewing` keeps what it had. */
  readonly stop: () => void;
}

/**
 * Follows the viewing that starts now on `player`: when it started on the device's clock, which
 * names it, where the picture first played from, and how long it played (`meterWatching`).
 *
 * @param clock - The monotonic clock to count on; `performance.now()` unless a test gives another.
 */
export const meterViewing = (
  player: PlayerPort,
  clock: MonotonicClock = performanceClock,
): ViewingMeter => {
  const startedAt = Date.now();
  const meter = meterWatching(player, clock);
  const positionNow = () => Math.round(Math.max(0, player.positionMs()));
  let fromPositionMs = playingNow(player) ? positionNow() : null;

  const unsubscribe = player.subscribe((event) => {
    if (event === "playing") fromPositionMs ??= positionNow();
  });

  return {
    viewing: () => ({
      startedAt,
      fromPositionMs: fromPositionMs ?? positionNow(),
      watchedMs: Math.round(meter.watchedMs()),
      utcOffsetMinutes: utcOffsetMinutes(),
    }),
    stop: () => {
      meter.stop();
      unsubscribe();
    },
  };
};

const EXIT_REPORT_TIMEOUT_MS = 2_000;

const EVENT_REPORTS: Readonly<Record<PlayerEvent, ProgressEvent | null>> = {
  playing: "resume",
  paused: "pause",
  seeked: "seek",
  ended: "ended",
  waiting: null,
};

/** What reports carry besides the start and the player. */
export interface ReportOptions {
  /** Whether playback follows a group session now. */
  readonly session: () => boolean;
  /** The clock the watched time counts on; `performance.now()` unless a test gives another. */
  readonly clock?: MonotonicClock;
}

/** Stops reporting; resolves once the last report went out or gave up. */
export type StopReporting = () => Promise<void>;

/**
 * Reports `start`'s progress on `player` with `movies.play.report` until stopped: every
 * `PROGRESS_INTERVAL_MS` while playing, and on pause, resume, seek, and end. Each report carries
 * the start's viewing: how long the picture played so far (`meterWatching`), whether playback
 * follows a group session, and the device's UTC offset. Stopping reports where playback stopped,
 * waiting at most two seconds for it. A report that fails is skipped; the next one carries the
 * position and the count again.
 */
export const reportProgress = (
  report: ReportCall,
  start: ReportedStart,
  player: PlayerPort,
  options: ReportOptions,
): StopReporting => {
  const meter = meterWatching(player, options.clock);

  const send = (event: ProgressEvent): Promise<void> =>
    report({
      fileId: start.file.id,
      positionMs: Math.round(Math.max(0, player.positionMs())),
      event,
      playbackId: start.playbackId,
      startedAt: start.startedAt,
      viewing: {
        watchedMs: Math.round(meter.watchedMs()),
        session: options.session(),
        utcOffsetMinutes: utcOffsetMinutes(),
      },
    }).then(
      () => undefined,
      () => undefined,
    );

  const unsubscribe = player.subscribe((event) => {
    const kind = EVENT_REPORTS[event];

    if (kind !== null) void send(kind);
  });

  const ticker = setInterval(() => {
    if (!player.isPaused()) void send("tick");
  }, PROGRESS_INTERVAL_MS);

  let stopped: Promise<void> | null = null;

  return () => {
    stopped ??= (() => {
      unsubscribe();
      clearInterval(ticker);

      const last = send("pause");

      meter.stop();

      return Promise.race([
        last,
        new Promise<void>((resolve) => {
          setTimeout(resolve, EXIT_REPORT_TIMEOUT_MS);
        }),
      ]);
    })();

    return stopped;
  };
};
