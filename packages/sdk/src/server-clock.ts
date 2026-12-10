import { estimateClockOffset } from "@lar-media/contracts/clock";
import { EpochMillis } from "@lar-media/contracts/units";
import { Data } from "effect";

/**
 * The longest round trip a reading of the server's clock counts from. The server read its clock
 * somewhere inside the trip, so the offset is off by at most half of it: 2 seconds.
 */
export const CLOCK_ROUND_TRIP_MAX_MS = 4_000;

/** Readings one measurement takes at most. */
const READINGS = 3;

/**
 * Every reading of the server's clock took longer than `CLOCK_ROUND_TRIP_MAX_MS` to come back, so
 * none of them tells the offset closely enough. Measure again later.
 */
export class ClockUnmeasured extends Data.TaggedError("ClockUnmeasured")<{
  /** The shortest round trip a reading took. */
  readonly roundTripMs: number;
}> {
  override get message(): string {
    return `Server clock unmeasured: its shortest reading took ${this.roundTripMs} ms`;
  }
}

/** Reads the server's clock until a reading comes back soon enough, `left` readings at most. */
const measure = async (
  serverTime: () => Promise<number>,
  now: () => number,
  left: number,
  shortest: number,
): Promise<number> => {
  const sentAt = now();
  const answer = EpochMillis.make(Math.round(await serverTime()));
  const offset = estimateClockOffset([{ sentAt, serverTime: answer, receivedAt: now() }]);

  if (offset !== undefined && offset.roundTripMs <= CLOCK_ROUND_TRIP_MAX_MS) {
    return Math.round(offset.offsetMs);
  }

  const shorter = Math.min(shortest, offset?.roundTripMs ?? shortest);

  if (left <= 1) throw new ClockUnmeasured({ roundTripMs: shorter });

  return measure(serverTime, now, left - 1, shorter);
};

/**
 * How far the server's clock runs ahead of this device's, in whole milliseconds: a time on `now`
 * plus the offset is the same moment on the server's clock. A device sends it with times it kept
 * on `now`, and the server moves them by it, so a call that waits to be delivered, as a Convex
 * client holds one through an outage, still lands with the right times.
 *
 * Reads `serverTime` (`core.server.time`) and takes the server's reading as made halfway through
 * the round trip. A trip longer than `CLOCK_ROUND_TRIP_MAX_MS`, such as a reading held through an
 * outage itself, or one the device's clock was set during, reads again, three readings at most.
 *
 * @param serverTime - Reads the server's clock, in milliseconds since the Unix epoch.
 * @param now - The device clock the times the offset goes with were kept on.
 * @returns The offset; rejects with `ClockUnmeasured` when every reading took too long, or as
 *   `serverTime` rejects.
 */
export const measureClockOffset = (
  serverTime: () => Promise<number>,
  now: () => number = Date.now,
): Promise<number> => measure(serverTime, now, READINGS, Number.POSITIVE_INFINITY);
