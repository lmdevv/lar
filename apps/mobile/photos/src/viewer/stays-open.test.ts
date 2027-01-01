import { describe, expect, it } from "vitest";

import { staysOpen } from "./stays-open";

describe("an open photo", () => {
  it("stays under its details, and as they close", () => {
    expect(staysOpen("/", "/photo-details")).toBe(true);
    expect(staysOpen("/", "/")).toBe(true);
  });

  it("makes way for any other screen, which it would cover", () => {
    for (const path of ["/albums", "/approve-device/ABCD-1234", "/your-account"]) {
      expect(staysOpen("/", path)).toBe(false);
    }
  });
});
