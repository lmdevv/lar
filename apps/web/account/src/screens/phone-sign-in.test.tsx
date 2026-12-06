import { DeviceSignInRefused, TransportError } from "@lar-media/sdk/effect";
import { describe, expect, it } from "vitest";

import { SharedDeviceError } from "@/session/account";

import { isDisabled, renderPage } from "./entry/render";
import { PhoneSignInView, approvalLink, expiresIn, failedStep } from "./phone-sign-in";
import type { PhoneStep } from "./phone-sign-in";

const noop = () => undefined;

const NOW = Date.UTC(2026, 11, 4, 15);

const page = (step: PhoneStep): string =>
  renderPage(
    <PhoneSignInView
      step={step}
      origin="http://lar.home:8080"
      now={NOW}
      onAgain={noop}
      onPassword={noop}
    />,
  );

const WAITING: PhoneStep = {
  kind: "waiting",
  code: { userCode: "HDKR-BGTL", expiresAt: NOW + 9 * 60_000 + 41_000 },
};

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

describe("PhoneSignInView", () => {
  it("shows the code as a QR code and in letters, with when it expires and where to enter it", () => {
    const html = page(WAITING);

    expect(html).toMatch(/<svg role="img" aria-label="Code to scan with your phone"/u);
    expect(html).toContain("HDKR-BGTL");
    expect(html).toContain("Expires in 9:41 · lar.home:8080/device");
    expect(html).not.toContain("Get a new code");
    expect(isDisabled(html, "Use a password instead")).toBe(false);
  });

  it("waits for a code before showing one", () => {
    const html = page({ kind: "starting" });

    expect(html).toContain('aria-label="Getting a code"');
    expect(html).not.toContain("HDKR-BGTL");
  });

  it("offers a new code once the phone denied it or it expired", () => {
    const denied = page({ kind: "refused", why: "denied" });

    expect(denied).toContain("Sign-in denied.");
    expect(isDisabled(denied, "Get a new code")).toBe(false);
    expect(page({ kind: "refused", why: "expired" })).toContain("The code expired.");
    expect(page({ kind: "failed", message: "Too many tries." })).toContain("Too many tries.");
  });

  it("sends a shared device to its picker", () => {
    expect(page({ kind: "sharedDevice" })).toMatch(/<a [^>]*href="\/"[^>]*>Go to the picker<\/a>/u);
  });
});
