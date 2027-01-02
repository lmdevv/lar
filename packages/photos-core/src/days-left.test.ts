import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { daysLeft, makeRecounts, staysText } from "./days-left";

const DAY = 86_400_000;

const NOW = Date.UTC(2026, 11, 26, 9);

describe("how long a photo of the trash stays", () => {
  it("is told in whole days, and as soon on its last", () => {
    expect(daysLeft(NOW + 12.6 * DAY, NOW)).toEqual({ short: "12 days", spoken: "12 days left" });
    expect(daysLeft(NOW + 30 * DAY, NOW).short).toBe("30 days");
    expect(daysLeft(NOW + 30 * DAY + 1, NOW).short).toBe("30 days");
    expect(daysLeft(NOW + 30 * DAY - 1, NOW).short).toBe("29 days");
    expect(daysLeft(NOW + DAY, NOW)).toEqual({ short: "1 day", spoken: "1 day left" });
    expect(daysLeft(NOW + DAY - 1, NOW)).toEqual({ short: "Soon", spoken: "goes soon" });
    expect(daysLeft(NOW - 3 * DAY, NOW).short).toBe("Soon");
  });

  it("is never more than there is", () => {
    fc.assert(
      fc.property(fc.integer({ min: -40 * DAY, max: 40 * DAY }), (left) => {
        const said = Number.parseInt(daysLeft(NOW + left, NOW).short, 10);

        expect((Number.isNaN(said) ? 0 : said) * DAY).toBeLessThanOrEqual(Math.max(0, left));
      }),
    );
  });
});

describe("counting the days again", () => {
  beforeEach(() => void vi.useFakeTimers());

  afterEach(() => void vi.useRealTimers());

  it("tells all that shows them at one moment, each minute and on a return, and then stops", () => {
    const returns = new Set<() => void>();
    const told: Array<string> = [];

    const subscribe = makeRecounts((listener) => {
      returns.add(listener);

      return () => void returns.delete(listener);
    });

    const leaveTile = subscribe(() => told.push("tile"));

    vi.advanceTimersByTime(30_000);

    const leaveDetails = subscribe(() => told.push("details"));

    vi.advanceTimersByTime(30_000);
    expect(told).toEqual(["tile", "details"]);
    expect(returns.size).toBe(1);

    leaveTile();

    for (const comeBack of returns) comeBack();

    expect(told).toEqual(["tile", "details", "details"]);

    leaveDetails();
    vi.advanceTimersByTime(600_000);
    expect(told).toHaveLength(3);
    expect(returns.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("says how long a photo stays as a sentence", () => {
  expect(staysText(daysLeft(0, 0))).toBe("Goes soon");
  expect(staysText(daysLeft(12 * DAY, 0))).toBe("12 days left");
});
