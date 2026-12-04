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
 * it comes sooner there, while each stalled renegotiation lowered the stream. Off Auto, and after
 * a stalled renegotiation on Auto that came back with the same stream, a renegotiation only
 * restarts that stream, so it waits longer, twice as long for each recovery.
 */

/** What the watchdog last knew about the playhead and its recoveries. */
export interface StallWatch {
  /** Where the playhead was when it last moved, or when watching began, and when. */
  readonly moved: { readonly positionMs: number; readonly atMs: number };
  /** Recoveries since playback last played on. */
  readonly attempts: number;
  /** Where the latest recovery restarted the stream; null before any. */
  readonly recoveredAtMs: number | null;
  /**
   * A stalled renegotiation since playback last played on came back with the same stream, so the
   * next stall on Auto waits as long as one off it.
   */
  readonly sameAgain: boolean;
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
}

/**
 * Off Auto, how long playback may stand still before the first recovery; each later one waits
 * twice as long, and a loading stream twice as long again.
 */
export const STALL_AFTER_MS = 15_000;

/** On Auto, how long playing playback may stand still before a recovery. */
export const AUTO_STALL_AFTER_MS = 8_000;

/** On Auto, how long a new stream or a seek may take to move before a recovery. */
export const AUTO_LOADING_STALL_AFTER_MS = 12_000;

const MOVED_MS = 250;

const RECOVERED_AFTER_MS = 10_000;

/** A watch starting at `positionMs` at `atMs`, with no recoveries yet. */
export const watching = (positionMs: number, atMs: number): StallWatch => ({
  moved: { positionMs, atMs },
  attempts: 0,
  recoveredAtMs: null,
  sameAgain: false,
});

const stallLimitMs = (watch: StallWatch, check: StallCheck): number => {
  if (check.auto && !watch.sameAgain) {
    return check.loading ? AUTO_LOADING_STALL_AFTER_MS : AUTO_STALL_AFTER_MS;
  }

  return STALL_AFTER_MS * 2 ** watch.attempts * (check.loading ? 2 : 1);
};

/** The watch after `check`, and what to do. */
export const checked = (
  watch: StallWatch,
  check: StallCheck,
): readonly [StallWatch, StallVerdict] => {
  const here = { positionMs: check.positionMs, atMs: check.atMs };

  if (!check.intended) return [{ ...watch, moved: here }, StallVerdict.Wait()];

  if (Math.abs(check.positionMs - watch.moved.positionMs) >= MOVED_MS) {
    const recovered =
      watch.recoveredAtMs !== null &&
      Math.abs(check.positionMs - watch.recoveredAtMs) >= RECOVERED_AFTER_MS;

    return [
      recovered ? watching(check.positionMs, check.atMs) : { ...watch, moved: here },
      StallVerdict.Wait(),
    ];
  }

  if (check.atMs - watch.moved.atMs < stallLimitMs(watch, check)) {
    return [watch, StallVerdict.Wait()];
  }

  if (watch.attempts >= MAX_RECOVERIES) return [watch, StallVerdict.GiveUp()];

  const attempt = watch.attempts + 1;

  return [
    { ...watch, moved: here, attempts: attempt, recoveredAtMs: check.positionMs },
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
): StallWatch => (isSameStream(replaced, answer) ? { ...watch, sameAgain: true } : watch);
