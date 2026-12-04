import { readScannedCode } from "@lar-media/mobile-core/scanned-code";
import { describe, expect, it } from "vitest";

import { parseInviteLink } from "@/lib/invite-link";

import { scanAction } from "./scan-action";
import type { ScanPlace } from "./scan-action";

const WELCOME: ScanPlace = { server: null, session: "signedOut" };

const SIGNED_OUT: ScanPlace = { server: "https://cinema.home", session: "signedOut" };

const SIGNED_IN: ScanPlace = { server: "https://cinema.home", session: "approves" };

const LIMITED: ScanPlace = { server: "https://cinema.home", session: "cannotApprove" };

/** What scanning `data` does at `place`, read the way the scanner reads it. */
const scan = (data: string, place: ScanPlace) =>
  scanAction(readScannedCode(data, parseInviteLink), place);

describe("scanAction", () => {
  it("opens an invite wherever the phone stands, its own server or another", () => {
    const opens = {
      kind: "openInvite",
      invite: { server: "https://cinema.home", code: "mi_abc.def" },
    };

    expect(scan("https://cinema.home/invite#mi_abc.def", WELCOME)).toEqual(opens);
    expect(scan("https://cinema.home/invite#mi_abc.def", SIGNED_OUT)).toEqual(opens);
    expect(scan("https://cinema.home/invite#mi_abc.def", SIGNED_IN)).toEqual(opens);
    expect(scan("https://other.home/invite#mi_abc.def", SIGNED_IN)).toEqual({
      kind: "openInvite",
      invite: { server: "https://other.home", code: "mi_abc.def" },
    });
    expect(scan("movies://invite?server=cinema.home&code=mi_abc.def", WELCOME)).toEqual({
      kind: "openInvite",
      invite: { server: "cinema.home", code: "mi_abc.def" },
    });
  });

  it("approves a device's code only from a session that may, on the device's server", () => {
    expect(scan("https://cinema.home/device?code=HD5R-5GTL", SIGNED_IN)).toEqual({
      kind: "approve",
      userCode: "HD5R-5GTL",
    });
    expect(scan("hd5r5gtl", SIGNED_IN)).toEqual({ kind: "approve", userCode: "HD5R-5GTL" });
    expect(scan("https://cinema.home/device?code=HD5R-5GTL", SIGNED_OUT)).toEqual({
      kind: "say",
      message: "Sign in first to approve this device.",
    });
    expect(scan("HD5R-5GTL", WELCOME)).toEqual({
      kind: "say",
      message: "Sign in first to approve this device.",
    });
    expect(scan("https://other.home/device?code=HD5R-5GTL", SIGNED_IN)).toEqual({
      kind: "say",
      message: "This device is signing in to other.home.",
    });
    expect(scan("HD5R-5GTL", LIMITED)).toEqual({
      kind: "say",
      message: "Sign in with your password to approve devices.",
    });
  });

  it("connects to a server's address unless the phone is on it already", () => {
    expect(scan("http://192.168.1.20:8096", WELCOME)).toEqual({
      kind: "connect",
      server: "http://192.168.1.20:8096",
    });
    expect(scan("https://other.home", SIGNED_IN)).toEqual({
      kind: "connect",
      server: "https://other.home",
    });
    expect(scan("https://cinema.home/", SIGNED_OUT)).toEqual({
      kind: "say",
      message: "Already connected to cinema.home.",
    });
  });

  it("says a code that isn't Lar's is not for it", () => {
    expect(scan("WIFI:S:home;T:WPA;P:secret;;", SIGNED_IN)).toEqual({
      kind: "say",
      message: "This QR code isn’t for Lar.",
    });
  });
});
