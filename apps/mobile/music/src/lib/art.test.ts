import { describe, expect, it } from "vitest";

import { placeholderColors } from "./art";

const HEX_COLOR = /^#[0-9a-f]{6}$/u;

describe("placeholderColors", () => {
  it("returns consistent valid hex gradient stops for the same seed", () => {
    const first = placeholderColors("artist-massive-attack");
    const second = placeholderColors("artist-massive-attack");

    expect(first).toEqual(second);
    expect(first).toHaveLength(2);
    expect(first[0]).toMatch(HEX_COLOR);
    expect(first[1]).toMatch(HEX_COLOR);
  });

  it("handles an empty seed without failing", () => {
    const colors = placeholderColors("");

    expect(colors[0]).toMatch(HEX_COLOR);
    expect(colors[1]).toMatch(HEX_COLOR);
  });

  it("spreads distinct seeds across multiple palette pairs", () => {
    const distinct = new Set(
      Array.from({ length: 100 }, (_, index) =>
        placeholderColors(`artist-${String(index)}`).join(","),
      ),
    );

    expect(distinct.size).toBeGreaterThanOrEqual(8);
  });
});
