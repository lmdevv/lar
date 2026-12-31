import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { daysLeft } from "./days-left";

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
