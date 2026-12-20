import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import { Data } from "effect";

import { MAX_RECOVERIES } from "./playback";

/**
 * Notices playback that should be moving and is not, and says when to start its stream again.
 * AVPlayer raises no error when its stream disappears (the media service restarted, a segment
 * answers 404 or 410, the session ended), and neither player raises one while a segment arrives
 * too slowly to play: each sits loading, so without this the spinner turns until the viewer gives
 * up.
 *
 * On Auto a renegotiation after a stall fits the stream to the connection (`ConnectionReport`), so
 * it comes sooner there, while each stalled renegotiation lowered the stream, and it counts every
 * second the playhead stood still within a window: a browser plays whatever it has, so a stream the
 * link cannot carry moves in fits and starts, with no single wait long enough. On Auto it also
 * counts no time a negotiation is in flight, the media service takes to start answering, or that
 * passed between two checks far apart. Off Auto, and after a stalled renegotiation on Auto that
 * came back with the same stream, a renegotiation only restarts that stream, so it waits for one
 * long stand-still, twice as long for each recovery.
 */

/** Where the playhead was, and when. */
interface Sighting {
  readonly positionMs: number;
  readonly atMs: number;
}

/** Last observed startup buffer and transfer progress while loading a stream. */
export interface StartupProgress {
  readonly bufferedAheadMs: number;
  readonly bytesLoaded: number;
  readonly atMs: number;
}

/** Startup buffer and transfer telemetry reported by a player while loading. */
export interface StartupSample {
  /** Buffered media ahead of the current playhead in milliseconds, or `null` when unavailable. */
  readonly bufferedAheadMs: number | null;
  /** Cumulative media bytes received for the current load, or `null` when unavailable. */
  readonly bytesLoaded: number | null;
}

/** What the watchdog last knew about the playhead and its recoveries. */
export interface StallWatch {
  /** Where the playhead was when it last moved, or when watching began, and when. */
  readonly moved: Sighting;
  /** Where the playhead was at the latest check, which the next check measures from. */
  readonly checked: Sighting;
  /**
   * On Auto while playing, the checks of the last `AUTO_STALL_WINDOW_MS` in which the playhead
   * stood still: when each ended and the time since the check before it.
   */
  readonly still: ReadonlyArray<{ readonly atMs: number; readonly ms: number }>;
  /** Recoveries since playback last played on. */
  readonly attempts: number;
  /** Where the latest recovery restarted the stream; null before any. */
  readonly recoveredAtMs: number | null;
  /**
   * A stalled renegotiation since playback last played on came back with the same stream, so the
   * next stall on Auto waits as long as one off it.
   */
  readonly sameAgain: boolean;
  /** Last observed startup buffer/byte progress while loading on Auto; null outside startup. */
  readonly startupProgress: StartupProgress | null;
  /**
   * True when startup has remained idle without playable buffer for at least
   * `SLOW_STARTUP_AFTER_MS` while not waiting on the media service's encoder.
   */
  readonly slowStartup: boolean;
}

/** What to do after a check. */
export type StallVerdict = Data.TaggedEnum<{
  /** Playback moves, is paused, or may still catch up. */
  Wait: {};
  /**
   * Start the stream again where it stopped, telling the media service the stream stood still
   * (`Replacing` `stalled`); `attempt` counts from 1.
   */
  Recover: { readonly attempt: number };
  /** Recovering did not help; stop and let the viewer retry. */
  GiveUp: {};
}>;

/** Constructors and matchers for `StallVerdict`. */
export const StallVerdict = Data.taggedEnum<StallVerdict>();

/** What a check sees. */
export interface StallCheck {
  readonly atMs: number;
  /** The believed position, which a reset or skipping player does not move. */
  readonly positionMs: number;
  /** The viewer wants playback to move: playing was asked for, and it has not ended or stopped. */
  readonly intended: boolean;
  /** A new stream or a seek is heading for a position a heavy transcode takes longer to reach. */
  readonly loading: boolean;
  /** The viewer chose Auto, where a renegotiation after a stall fits the stream to the connection. */
  readonly auto: boolean;
  /** What the player can tell of the media service's part in a stand-still. */
  readonly service: ServiceState;
  /**
   * When the negotiation for a new stream in flight began, on the clock of `atMs`; null while none
   * is. On Auto the stream standing still is being replaced, so it does not count, for up to
   * `NEGOTIATION_PATIENCE_MS` from then.
   */
  readonly negotiatingSinceMs: number | null;
  /** Optional buffer and byte progress sample while loading a stream on Auto. */
  readonly startup?: StartupSample | undefined;
}

/**
 * The media service's part in a stand-still, as far as the player can tell. `waiting`: a request
 * waits for the service to start answering, such as for a segment its encoder has not made yet,
 * so the service is late, not the link, and a new stream would start that work over; on Auto that
 * time does not count. `unknown`:
 * the stream is an encode, which a slow server can make late, and the player cannot see when
 * answers begin, so a slow server and a slow link look alike. `answering` otherwise, as for a copy,
 * which no encoder makes.
 */
export type ServiceState = "answering" | "waiting" | "unknown";

/**
 * Off Auto, how long playback may stand still before the first recovery; each later one waits
 * twice as long, and a loading stream twice as long again.
 */
export const STALL_AFTER_MS = 15_000;

/**
 * On Auto, how long playing playback may stand still before a recovery, counted over the checks of
 * the last `AUTO_STALL_WINDOW_MS`.
 */
export const AUTO_STALL_AFTER_MS = 8_000;

/** The window `AUTO_STALL_AFTER_MS` is counted in. */
export const AUTO_STALL_WINDOW_MS = 16_000;

/** On Auto, how long a new stream or a seek may take to move, in one stand-still, before a recovery. */
export const AUTO_LOADING_STALL_AFTER_MS = 12_000;

/** On Auto, how long startup may sit idle without playable buffer before marking `slowStartup`. */
export const SLOW_STARTUP_AFTER_MS = 5_000;

/**
 * On Auto with a player that reports fragment byte progress (`service === "answering"`), how long
 * startup may sit idle after receiving bytes without playable buffer before recovering early.
 */
export const STALLED_AFTER_BYTES_MS = 5_000;

/**
 * On Auto, how long a negotiation in flight holds the watch off, from when it began. A recovery
 * meanwhile would replace it, and the media service changes the stream for its latest negotiation
 * only; one that has not answered by then counts as standing still, so a negotiation that never
 * answers is replaced. Off Auto a negotiation in flight holds nothing off.
 */
export const NEGOTIATION_PATIENCE_MS = 30_000;

/** How often the players check the playhead. */
export const STALL_CHECK_MS = 1_000;

/**
 * On Auto, a check this long after the one before follows a gap in which the checks did not run: a
 * hidden page whose timers the browser held back, a sleeping computer, a suspended app, a main
 * thread kept busy. The gap does not count as standing still, and what the checks saw before it
 * still does when the playhead is where it was. A loading stream's recovery is then late by its
 * gaps and no more; playing playback's is too while the gaps leave `AUTO_STALL_AFTER_MS` of checks
 * inside the window, and checks further apart than that count nothing.
 */
const CHECK_GAP_MS = 5 * STALL_CHECK_MS;

const MOVED_MS = 250;

const BUFFER_GROWTH_MS = 250;

const PLAYABLE_BUFFER_MS = 500;

const RECOVERED_AFTER_MS = 10_000;

const nonNegative = (value: number | null): number =>
  value !== null && Number.isFinite(value) && value > 0 ? value : 0;

/** A watch starting at `positionMs` at `atMs`, with no recoveries yet. */
export const watching = (positionMs: number, atMs: number): StallWatch => ({
  moved: { positionMs, atMs },
  checked: { positionMs, atMs },
  still: [],
  attempts: 0,
  recoveredAtMs: null,
  sameAgain: false,
  startupProgress: null,
  slowStartup: false,
});

/**
 * Whether the Auto limits apply: on Auto, unless a stalled renegotiation brought back the same
 * stream, or a slow server could be what keeps this one still.
 */
const quick = (watch: StallWatch, check: StallCheck): boolean =>
  check.auto && !watch.sameAgain && check.service !== "unknown";

/** One long stand-still's limit: on Auto while loading, and otherwise as off Auto. */
const stallLimitMs = (watch: StallWatch, check: StallCheck): number =>
  quick(watch, check)
    ? AUTO_LOADING_STALL_AFTER_MS
    : STALL_AFTER_MS * 2 ** watch.attempts * (check.loading ? 2 : 1);

/** The stand-still checks of the window ending at `here`, with this one when it stood still. */
const stillWithin = (watch: StallWatch, here: Sighting): StallWatch["still"] => {
  const stood = Math.abs(here.positionMs - watch.checked.positionMs) < MOVED_MS;

  return [
    ...watch.still,
    ...(stood ? [{ atMs: here.atMs, ms: here.atMs - watch.checked.atMs }] : []),
  ].filter((check) => check.atMs > here.atMs - AUTO_STALL_WINDOW_MS);
};

const stoodStillMs = (still: StallWatch["still"]): number =>
  still.reduce((total, check) => total + check.ms, 0);

/** The watch after `check`, and what to do. */
export const checked = (
  watch: StallWatch,
  check: StallCheck,
): readonly [StallWatch, StallVerdict] => {
  const here = { positionMs: check.positionMs, atMs: check.atMs };

  const afresh: StallWatch = {
    ...watch,
    moved: here,
    checked: here,
    still: [],
    startupProgress: null,
    slowStartup: false,
  };

  if (!check.intended) return [afresh, StallVerdict.Wait()];

  if (check.auto) {
    if (
      check.negotiatingSinceMs !== null &&
      check.atMs - check.negotiatingSinceMs <= NEGOTIATION_PATIENCE_MS
    ) {
      return [afresh, StallVerdict.Wait()];
    }

    if (check.service === "waiting") {
      const startupProgress =
        check.loading && watch.startupProgress !== null
          ? { ...watch.startupProgress, atMs: check.atMs }
          : null;

      return [
        { ...watch, moved: here, checked: here, startupProgress, slowStartup: false },
        StallVerdict.Wait(),
      ];
    }

    const gapMs = check.atMs - watch.checked.atMs;

    if (gapMs >= CHECK_GAP_MS) {
      // A playhead that moved over the gap was playing: the watch starts again from here.
      if (Math.abs(check.positionMs - watch.checked.positionMs) >= MOVED_MS) {
        return [afresh, StallVerdict.Wait()];
      }

      const moved = { positionMs: watch.moved.positionMs, atMs: watch.moved.atMs + gapMs };

      const startupProgress =
        check.loading && watch.startupProgress !== null
          ? { ...watch.startupProgress, atMs: watch.startupProgress.atMs + gapMs }
          : null;

      return [
        {
          ...watch,
          moved,
          checked: here,
          startupProgress,
          slowStartup: check.loading && watch.slowStartup,
        },
        StallVerdict.Wait(),
      ];
    }
  }

  // On Auto while playing, the stand-stills of a window count; a new stream or a seek starts it.
  const windowed = quick(watch, check) && !check.loading;
  const still = windowed ? stillWithin(watch, here) : [];
  const moved = Math.abs(check.positionMs - watch.moved.positionMs) >= MOVED_MS;

  if (
    moved &&
    watch.recoveredAtMs !== null &&
    Math.abs(check.positionMs - watch.recoveredAtMs) >= RECOVERED_AFTER_MS
  ) {
    return [watching(check.positionMs, check.atMs), StallVerdict.Wait()];
  }

  let startupProgress: StartupProgress | null = null;
  let slowStartup = false;
  let stalledAfterBytes = false;

  if (!moved && check.auto && check.loading && check.startup !== undefined) {
    const buffered = nonNegative(check.startup.bufferedAheadMs);
    const bytes = nonNegative(check.startup.bytesLoaded);

    if (watch.startupProgress === null) {
      startupProgress = { bufferedAheadMs: buffered, bytesLoaded: bytes, atMs: check.atMs };
    } else if (
      buffered >= watch.startupProgress.bufferedAheadMs + BUFFER_GROWTH_MS ||
      bytes > watch.startupProgress.bytesLoaded
    ) {
      return [
        {
          ...watch,
          moved: here,
          checked: here,
          still: [],
          startupProgress: { bufferedAheadMs: buffered, bytesLoaded: bytes, atMs: check.atMs },
          slowStartup: false,
        },
        StallVerdict.Wait(),
      ];
    } else {
      startupProgress = watch.startupProgress;
      const idleMs = check.atMs - watch.startupProgress.atMs;

      slowStartup = idleMs >= SLOW_STARTUP_AFTER_MS && buffered < PLAYABLE_BUFFER_MS;
      stalledAfterBytes =
        quick(watch, check) &&
        check.startup.bytesLoaded !== null &&
        bytes > 0 &&
        buffered < PLAYABLE_BUFFER_MS &&
        idleMs >= STALLED_AFTER_BYTES_MS;
    }
  }

  const next: StallWatch = {
    ...watch,
    moved: moved ? here : watch.moved,
    checked: here,
    still,
    startupProgress,
    slowStartup,
  };

  const due = windowed
    ? stoodStillMs(still) >= AUTO_STALL_AFTER_MS
    : stalledAfterBytes || (!moved && check.atMs - watch.moved.atMs >= stallLimitMs(watch, check));

  if (!due) return [next, StallVerdict.Wait()];

  if (watch.attempts >= MAX_RECOVERIES) return [next, StallVerdict.GiveUp()];

  const attempt = watch.attempts + 1;

  return [
    {
      ...next,
      moved: here,
      still: [],
      attempts: attempt,
      recoveredAtMs: check.positionMs,
      startupProgress: null,
      slowStartup: false,
    },
    StallVerdict.Recover({ attempt }),
  ];
};

const limitOf = (stream: NegotiateResponse): number =>
  stream.connection?.limit ?? Number.POSITIVE_INFINITY;

/**
 * Whether `answer` is the stream `replaced` was: the same mode and picture, and no lower limit. On
 * Auto the media service sends the same stream after a stall it judges its own, such as an
 * encoder running late, and at the lowest quality it has.
 */
const isSameStream = (replaced: NegotiateResponse, answer: NegotiateResponse): boolean =>
  answer.mode === replaced.mode &&
  answer.video.codec === replaced.video.codec &&
  answer.video.width === replaced.video.width &&
  answer.video.height === replaced.video.height &&
  answer.video.dynamicRange === replaced.video.dynamicRange &&
  limitOf(answer) >= limitOf(replaced);

/**
 * The watch after the media service answered a renegotiation for a stream that stood still
 * (`Replacing` `stalled`) with `answer` in place of `replaced`. The same stream again means a
 * renegotiation only restarts it, so until playback plays on, the next stall waits as long as one
 * off Auto, and each recovery still counts toward giving up.
 */
export const answered = (
  watch: StallWatch,
  replaced: NegotiateResponse,
  answer: NegotiateResponse,
): StallWatch => ({
  ...watch,
  sameAgain: watch.sameAgain || isSameStream(replaced, answer),
  startupProgress: null,
  slowStartup: false,
});
