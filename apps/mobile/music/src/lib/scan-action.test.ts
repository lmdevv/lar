import { readScannedCode } from "@lar-media/mobile-core/scanned-code";
import { describe, expect, it } from "vitest";

import { approvalLink } from "./device-code";
import { parseEntryLink } from "./entry-link";
import { inviteLink, resetLink } from "./links";
import { scanAction } from "./scan-action";
import type { ScanPlace } from "./scan-action";

const HOME = "https://music.home";

const WELCOME: ScanPlace = { server: null, session: "signedOut" };

const SIGNED_OUT: ScanPlace = { server: HOME, session: "signedOut" };

const SIGNED_IN: ScanPlace = { server: HOME, session: "approves" };

const LIMITED: ScanPlace = { server: HOME, session: "cannotApprove" };

/** What scanning `data` does at `place`, read the way the scanner reads it. */
const scan = (data: string, place: ScanPlace) =>
  scanAction(readScannedCode(data, parseEntryLink), place);

describe("scanAction", () => {
  it("opens an invite or reset link wherever the phone stands, its own server or another", () => {
    const opens = {
      kind: "openLink",
      link: { kind: "invite", secret: "mi_abc.def", server: HOME },
    };

    expect(scan(inviteLink(HOME, "mi_abc.def"), WELCOME)).toEqual(opens);
    expect(scan(inviteLink(HOME, "mi_abc.def"), SIGNED_OUT)).toEqual(opens);
    expect(scan(inviteLink(HOME, "mi_abc.def"), SIGNED_IN)).toEqual(opens);
    expect(scan(inviteLink("https://other.home", "mi_abc.def"), SIGNED_IN)).toEqual({
      kind: "openLink",
      link: { kind: "invite", secret: "mi_abc.def", server: "https://other.home" },
    });
    expect(scan(resetLink(HOME, "mr_tok"), SIGNED_OUT)).toEqual({
      kind: "openLink",
      link: { kind: "reset", secret: "mr_tok", server: HOME },
    });
    expect(scan("music://invite/mi_abc.def?server=music.home", WELCOME)).toEqual({
      kind: "openLink",
      link: { kind: "invite", secret: "mi_abc.def", server: "music.home" },
    });
  });

  it("approves a device's code only from a session that may, on the device's server", () => {
    expect(scan(approvalLink(HOME, "HD5R-5GTL"), SIGNED_IN)).toEqual({
      kind: "approve",
      userCode: "HD5R-5GTL",
    });
    expect(scan("hd5r5gtl", SIGNED_IN)).toEqual({ kind: "approve", userCode: "HD5R-5GTL" });
    expect(scan(approvalLink(HOME, "HD5R-5GTL"), SIGNED_OUT)).toEqual({
      kind: "say",
      message: "Sign in first to approve this device.",
    });
    expect(scan("HD5R-5GTL", WELCOME)).toEqual({
      kind: "say",
      message: "Sign in first to approve this device.",
    });
    expect(scan(approvalLink("https://other.home", "HD5R-5GTL"), SIGNED_IN)).toEqual({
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
    expect(scan("https://music.home/", SIGNED_OUT)).toEqual({
      kind: "say",
      message: "Already connected to music.home.",
    });
  });

  it("says a code that isn't Lar's is not for it", () => {
    expect(scan("WIFI:S:home;T:WPA;P:secret;;", SIGNED_IN)).toEqual({
      kind: "say",
      message: "This QR code isn’t for Lar.",
    });
  });
});
