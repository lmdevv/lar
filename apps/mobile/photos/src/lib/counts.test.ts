import { describe, expect, it } from "vitest";

import { countOf, photosIn } from "./counts";

describe("counts", () => {
  it("adds up the months of a timeline", () => {
    expect(photosIn([])).toBe(0);
    expect(photosIn([{ count: 3 }, { count: 1200 }])).toBe(1203);
  });

  it("names one thing and many", () => {
    expect(countOf(1, "photo", "photos")).toBe("1 photo");
    expect(countOf(12, "photo", "photos")).toBe("12 photos");
  });
});
