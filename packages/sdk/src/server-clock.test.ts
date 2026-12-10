import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { CLOCK_ROUND_TRIP_MAX_MS, ClockUnmeasured, measureClockOffset } from "./server-clock";

/**
 * One reading's trip: how long the call took to reach the server and its answer to come back, and
 * how far the device's clock was set meanwhile.
 */
interface Trip {
  readonly outMs: number;
  readonly backMs: number;
  readonly stepMs?: number;
}

/**
 * A device whose clock runs `aheadMs` ahead of the server's, reading the server's clock over trips
 * that take `trips` in turn; it records each reading's server time.
 */
const device = (aheadMs: number, trips: ReadonlyArray<Trip>) => {
  const clock = { server: 1_765_000_000_000, aheadMs };
  const read: Array<number> = [];
  let next = 0;

  const serverTime = (): Promise<number> => {
    const trip = trips[next] ?? { outMs: 0, backMs: 0 };

    next += 1;
    clock.server += trip.outMs;
    read.push(clock.server);
    const serverAt = clock.server;

    clock.server += trip.backMs;
    clock.aheadMs += trip.stepMs ?? 0;

    return Promise.resolve(serverAt);
  };

  return { now: () => clock.server + clock.aheadMs, serverTime, read };
};

describe("measureClockOffset", () => {
  it("measures a clock 3 minutes fast as 3 minutes behind the server's", async () => {
    const phone = device(180_000, [{ outMs: 40, backMs: 40 }]);

    await expect(measureClockOffset(phone.serverTime, phone.now)).resolves.toBe(-180_000);
  });

  it("reads again past a reading held a minute, as a Convex client holds one through an outage", async () => {
    const phone = device(180_000, [
      { outMs: 60_000, backMs: 30 },
      { outMs: 30, backMs: 30 },
    ]);

    await expect(measureClockOffset(phone.serverTime, phone.now)).resolves.toBe(-180_000);
    expect(phone.read).toHaveLength(2);
  });

  it("reads again past a reading the device's clock was set back during", async () => {
    const phone = device(0, [
      { outMs: 20, backMs: 20, stepMs: -5_000 },
      { outMs: 20, backMs: 20 },
    ]);

    await expect(measureClockOffset(phone.serverTime, phone.now)).resolves.toBe(5_000);
    expect(phone.read).toHaveLength(2);
  });

  it("gives up after three readings that each took too long", async () => {
    const slow = { outMs: 2_500, backMs: 2_500 };
    const phone = device(0, [slow, slow, slow, { outMs: 0, backMs: 0 }]);

    await expect(measureClockOffset(phone.serverTime, phone.now)).rejects.toStrictEqual(
      new ClockUnmeasured({ roundTripMs: 5_000 }),
    );
    expect(phone.read).toHaveLength(3);
  });

  it("is off by at most half the longest round trip it takes, however the trip splits", async () => {
    const trip = fc
      .tuple(
        fc.integer({ min: 0, max: CLOCK_ROUND_TRIP_MAX_MS }),
        fc.integer({ min: 0, max: CLOCK_ROUND_TRIP_MAX_MS }),
      )
      .map(([roundTripMs, out]) => ({ outMs: out % (roundTripMs + 1), roundTripMs }));

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: -86_400_000, max: 86_400_000 }),
        fc.integer({ min: 0, max: 120_000 }),
        trip,
        async (aheadMs, heldMs, { outMs, roundTripMs }) => {
          const phone = device(aheadMs, [
            { outMs: heldMs, backMs: CLOCK_ROUND_TRIP_MAX_MS + 1 },
            { outMs, backMs: roundTripMs - outMs },
          ]);

          const offset = await measureClockOffset(phone.serverTime, phone.now);

          expect(Math.abs(offset + aheadMs)).toBeLessThanOrEqual(CLOCK_ROUND_TRIP_MAX_MS / 2);
        },
      ),
    );
  });
});
