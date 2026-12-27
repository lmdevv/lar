import { describe, expect, it } from "vitest";

import { roomText, sizeText } from "./size-text";

describe("a size in words", () => {
  it("is in decimal units, with a decimal from GB up only where it has one", () => {
    expect(
      [0, 999, 182_000_000, 4_100_000_000, 50_000_000_000, 612_300_000_000, 1_250_000_000_000].map(
        sizeText,
      ),
    ).toEqual(["0 B", "999 B", "182 MB", "4.1 GB", "50 GB", "612.3 GB", "1.25 TB"]);
  });

  it("goes on to the next unit where rounding reaches it, and stays in the last", () => {
    expect([999_600, 999_960_000, 999_940_000_000, 2e18].map(sizeText)).toEqual([
      "1 MB",
      "1 GB",
      "999.9 GB",
      "2000 PB",
    ]);
  });

  it("is never below nothing", () => {
    expect(sizeText(-1_000_000)).toBe("0 B");
  });

  it("says what a limit is of, where there is one", () => {
    expect(roomText({ usedBytes: 12_300_000_000, limitBytes: null })).toBe("12.3 GB");
    expect(roomText({ usedBytes: 0, limitBytes: 50_000_000_000 })).toBe("0 B of 50 GB");
  });
});
