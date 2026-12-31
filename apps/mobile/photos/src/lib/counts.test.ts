import { describe, expect, it } from "vitest";

import { countOf } from "./counts";

describe("counts", () => {
  it("names one thing and many", () => {
    expect(countOf(1, "photo", "photos")).toBe("1 photo");
    expect(countOf(12, "photo", "photos")).toBe("12 photos");
  });
});
