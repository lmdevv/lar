import { DeviceSignInRefused, TransportError } from "@lar-media/sdk/effect";
import { describe, expect, it } from "vitest";

import { SharedDeviceError } from "@/session/account";

import { approvalLink, expiresIn, failedStep } from "./phone-sign-in";

const NOW = Date.UTC(2026, 11, 4, 15);

describe("approvalLink", () => {
  it("opens the device page with the code, as the movies app's scanner reads it", () => {
    expect(approvalLink("http://lar.home:8080", "HDKR-BGTL")).toBe(
      "http://lar.home:8080/device?code=HDKR-BGTL",
    );
  });
});

describe("expiresIn", () => {
  it("counts down in minutes and seconds, and stops at zero", () => {
    expect(expiresIn(NOW + 9 * 60_000 + 41_000, NOW)).toBe("Expires in 9:41");
    expect(expiresIn(NOW + 5_000, NOW)).toBe("Expires in 0:05");
    expect(expiresIn(NOW - 1_000, NOW)).toBe("Expires in 0:00");
    expect(
      expiresIn(NOW + 600_400, NOW),
      "a fresh code, read on a clock that ticked before it came",
    ).toBe("Expires in 10:00");
  });
});

describe("failedStep", () => {
  it("tells a denied code from an expired one, a shared device, and any other failure", () => {
    expect(failedStep(new DeviceSignInRefused({ state: "denied", message: "Denied" }))).toEqual({
      kind: "refused",
      why: "denied",
    });
    expect(failedStep(new DeviceSignInRefused({ state: "expired", message: "Expired" }))).toEqual({
      kind: "refused",
      why: "expired",
    });
    expect(failedStep(new SharedDeviceError())).toEqual({ kind: "sharedDevice" });
    expect(
      failedStep(new TransportError({ operation: "start", message: "Down", cause: null })),
    ).toEqual({
      kind: "failed",
      message: "Can't reach the server. Check the connection and try again.",
    });
  });
});
