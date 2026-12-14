import { describe, expect, it } from "vitest";

import { mobileDeviceName } from "./device-name";

describe("iOS device registry names", () => {
  it("distinguishes both apps on the same phone", () => {
    expect(mobileDeviceName("  Aiko’s iPhone  ", "iPhone", "Music")).toBe("Aiko’s iPhone (Music)");
    expect(mobileDeviceName("  Aiko’s iPhone  ", "iPhone", "Movies")).toBe(
      "Aiko’s iPhone (Movies)",
    );
  });

  it("keeps the app name within the registry’s 80-character limit", () => {
    expect(mobileDeviceName("i".repeat(80), "iPhone", "Movies")).toBe(`${"i".repeat(71)} (Movies)`);
    expect(mobileDeviceName("  ", "iPad", "Music")).toBe("iPad (Music)");
  });
});
