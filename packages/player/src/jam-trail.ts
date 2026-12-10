/**
 * How a device followed a Jam, as lines for its device reports (`device-reports.ts`): each change
 * in how it follows, and at most one summary of its corrections per `JAM_CORRECTIONS_WINDOW_MS`.
 * Buffering counts once it lasts `JAM_BUFFERING_NOTICE_MS`, as a stall does in a playback's
 * reports: the short wait after each of the follower's seeks says nothing.
 * `SessionPlayback`, its follower, and `SessionPresence` tell it what they decided as they decide
 * it; nothing here is read back by a decision.
 */
import type { FollowerState, FollowerWatch } from "@lar-media/contracts/follower";
import { PlayerCommand } from "@lar-media/contracts/follower-policy";
import {
  DeviceObservation,
  JAM_CORRECTIONS_WINDOW_MS,
  type JamFollowState,
  MAX_DEVICE_SPAN_MS,
  MAX_DRIFT_MS,
} from "@lar-media/contracts/diagnostics";

import { type DeviceReports, tellDevice } from "./device-reports";
import type { SessionTimers } from "./session-playback";

/** How long the follower buffers before a line says so. */
export const JAM_BUFFERING_NOTICE_MS = 250;

/** What one window of corrections counted. */
interface Window {
  readonly startedAt: number;
  seeks: number;
  nudges: number;
  /** Each drift measured, clamped to `MAX_DRIFT_MS`, in ascending order. */
  readonly drifts: Array<number>;
  ignored: number;
  dropped: number;
  refused: number;
}

const freshWindow = (startedAt: number): Window => ({
  startedAt,
  seeks: 0,
  nudges: 0,
  drifts: [],
  ignored: 0,
  dropped: 0,
  refused: 0,
});

/** Puts `value` into `values`, which stay in ascending order: Hermes has no `toSorted`. */
const insertInOrder = (values: Array<number>, value: number): void => {
  const at = values.findIndex((held) => held > value);

  values.splice(at === -1 ? values.length : at, 0, value);
};

const medianOf = (sorted: ReadonlyArray<number>): number | null => {
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];

  if (upper === undefined) return null;

  return sorted.length % 2 === 1 ? upper : Math.round(((sorted[middle - 1] ?? upper) + upper) / 2);
};

/** The drift furthest from the shared position, ahead or behind. */
const worstOf = (sorted: ReadonlyArray<number>): number | null => {
  const lowest = sorted[0];
  const highest = sorted.at(-1);

  if (lowest === undefined || highest === undefined) return null;

  return Math.abs(lowest) > Math.abs(highest) ? lowest : highest;
};

/** How `state` follows, as a line names it: a settled stall hold is `held`. */
const followOf = (state: FollowerState): JamFollowState =>
  state.holding?.kind === "held" ? "held" : state.follow;

/** Tells a device's reports how it followed the Jams it was in. Never throws. */
export class JamTrail {
  readonly #reports: DeviceReports;
  readonly #now: () => number;
  readonly #after: SessionTimers["after"];
  /** The Jam this device follows, or null outside one. */
  #jamId: string | null = null;
  /** How it last said it follows that Jam, or null before it said. */
  #told: JamFollowState | null = null;
  #window: Window | null = null;
  /** Cancels the buffering line waiting for its notice, or null when none waits. */
  #buffering: (() => void) | null = null;

  /** @param timers - This device's wall clock, in milliseconds since the Unix epoch, and timers. */
  constructor(reports: DeviceReports, timers: Pick<SessionTimers, "now" | "after">) {
    this.#reports = reports;
    this.#now = timers.now;
    this.#after = timers.after;
  }

  /** The device follows Jam `jamId` from now on. */
  joined(jamId: string): void {
    if (this.#jamId === jamId) return;

    if (this.#jamId !== null) this.left(this.#jamId);
    this.#cancelBuffering();
    this.#jamId = jamId;
    this.#told = null;
    this.#window = freshWindow(this.#now());
  }

  /** The follower of Jam `jamId` stands at `state`. */
  followed(jamId: string, state: FollowerState): void {
    const follows = followOf(state);

    if (follows !== "buffering") {
      this.#say(jamId, follows);

      return;
    }

    this.joined(jamId);

    if (this.#told === "buffering" || this.#buffering !== null) return;

    this.#buffering = this.#after(JAM_BUFFERING_NOTICE_MS, () => {
      this.#buffering = null;

      if (this.#jamId === jamId) this.#say(jamId, "buffering");
    });
  }

  /** Jam `jamId` plays a song this person may not play, so nothing plays here. */
  unavailable(jamId: string): void {
    this.#say(jamId, "unavailable");
  }

  /** The device stopped following Jam `jamId`: the person left or was removed, or it ended. */
  left(jamId: string): void {
    if (this.#jamId !== jamId) return;

    this.#cancelBuffering();
    this.#summarize();
    this.#report(() => DeviceObservation.cases.JamFollow.make({ jamId, state: "left" }));
    this.#jamId = null;
    this.#told = null;
    this.#window = null;
  }

  /** What a follower of Jam `jamId` tells of its corrections and the events it ignored. */
  watchFor(jamId: string): FollowerWatch {
    return {
      corrected: (driftMs, commands, playbackRate) => {
        this.#count(jamId, (window) => {
          for (const command of commands) {
            if (PlayerCommand.$is("Seek")(command)) window.seeks += 1;

            if (PlayerCommand.$is("SetRate")(command) && command.rate !== playbackRate) {
              window.nudges += 1;
            }
          }

          if (driftMs !== null) {
            insertInOrder(
              window.drifts,
              Math.min(MAX_DRIFT_MS, Math.max(-MAX_DRIFT_MS, Math.round(driftMs))),
            );
          }
        });
      },
      ignored: () => {
        this.#count(jamId, (window) => {
          window.ignored += 1;
        });
      },
    };
  }

  /** The device threw away `count` samples of the server's clock, whose clocks disagreed. */
  droppedClockSamples(count: number): void {
    if (this.#jamId === null) return;

    this.#count(this.#jamId, (window) => {
      window.dropped += count;
    });
  }

  /** The Jam refused a move from this person, who may not control it. */
  refusedMove(): void {
    if (this.#jamId === null) return;

    this.#count(this.#jamId, (window) => {
      window.refused += 1;
    });
  }

  #cancelBuffering(): void {
    this.#buffering?.();
    this.#buffering = null;
  }

  #say(jamId: string, state: JamFollowState): void {
    this.joined(jamId);
    this.#cancelBuffering();

    if (this.#told === state) return;
    this.#told = state;
    this.#report(() => DeviceObservation.cases.JamFollow.make({ jamId, state }));
  }

  /** Counts into the window of Jam `jamId`, then closes the window once it ran its length. */
  #count(jamId: string, add: (window: Window) => void): void {
    const window = this.#window;

    if (this.#jamId !== jamId || window === null) return;
    add(window);

    if (this.#now() - window.startedAt >= JAM_CORRECTIONS_WINDOW_MS) this.#summarize();
  }

  /** Reports the window's summary, when it counted anything, and starts the next. */
  #summarize(): void {
    const window = this.#window;
    const jamId = this.#jamId;
    const now = this.#now();

    if (window === null || jamId === null) return;
    this.#window = freshWindow(now);

    const quiet =
      window.drifts.length === 0 &&
      window.seeks + window.nudges + window.ignored + window.dropped + window.refused === 0;

    if (quiet) return;

    this.#report(() =>
      DeviceObservation.cases.JamCorrections.make({
        jamId,
        windowMs: Math.min(MAX_DEVICE_SPAN_MS, Math.max(0, Math.round(now - window.startedAt))),
        seeks: window.seeks,
        nudges: window.nudges,
        samples: window.drifts.length,
        medianDriftMs: medianOf(window.drifts),
        worstDriftMs: worstOf(window.drifts),
        ignoredEvents: window.ignored,
        droppedClockSamples: window.dropped,
        refusedMoves: window.refused,
      }),
    );
  }

  #report(build: () => DeviceObservation): void {
    tellDevice(this.#reports, build);
  }
}
