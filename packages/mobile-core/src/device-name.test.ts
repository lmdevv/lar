import { describe, expect, it } from "vitest";

import { mobileDeviceName } from "./device-name";

describe("iOS device registry names", () => {
  it("distinguishes the apps on the same phone", () => {
    expect(mobileDeviceName("  Aiko’s iPhone  ", "iPhone", "Music")).toBe("Aiko’s iPhone (Music)");
    expect(mobileDeviceName("  Aiko’s iPhone  ", "iPhone", "Movies")).toBe(
      "Aiko’s iPhone (Movies)",
    );
    expect(mobileDeviceName("  Aiko’s iPhone  ", "iPhone", "Photos")).toBe(
      "Aiko’s iPhone (Photos)",
    );
  });

  it("reserves room for each label within the registry’s 64 code points", () => {
    const phone = "i".repeat(57);

    expect(mobileDeviceName(phone, "iPhone", "Movies")).toBe(`${"i".repeat(55)} (Movies)`);
    expect(mobileDeviceName(phone, "iPhone", "Music")).toBe(`${"i".repeat(56)} (Music)`);
  });

  it("counts whole code points after NFKC expands the phone name", () => {
    expect(mobileDeviceName("ﬃ📱".repeat(20), "iPhone", "Music")).toBe(
      `${"ffi📱".repeat(14)} (Music)`,
    );
  });

  it("uses the device family when the phone name is blank", () => {
    expect(mobileDeviceName("  ", "iPad", "Music")).toBe("iPad (Music)");
  });
});
