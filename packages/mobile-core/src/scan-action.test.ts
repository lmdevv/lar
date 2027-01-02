import { Buffer } from "node:buffer";

import { describe, expect, it } from "vitest";

import { approvalLink } from "./device-code";
import { scanAction } from "./scan-action";
import type { ScanPlace } from "./scan-action";
import { readScannedCode } from "./scanned-code";

const HOME = "https://cinema.home";

const TV_KEY = Buffer.alloc(32, 9).toString("base64url");

const WELCOME: ScanPlace = { server: null, session: "signedOut" };

const SIGNED_OUT: ScanPlace = { server: HOME, session: "signedOut" };

const SIGNED_IN: ScanPlace = { server: HOME, session: "approves" };

const LIMITED: ScanPlace = { server: HOME, session: "cannotApprove" };

const parseInvite = (text: string): { readonly server: string; readonly code: string } | null => {
  const match = /^(?<server>https?:\/\/[^?#\s]+?)\/invite#(?<code>[^#\s]+)$/iu.exec(text);

  return match?.groups === undefined
    ? null
    : { server: match.groups["server"] ?? "", code: match.groups["code"] ?? "" };
};

const scan = (data: string, place: ScanPlace) =>
  scanAction(readScannedCode(data, parseInvite), place);

describe("scanAction", () => {
  it("opens an invite wherever the phone stands, its own server or another", () => {
    const opens = { kind: "openInvite", invite: { server: HOME, code: "mi_abc.def" } };

    expect(scan(`${HOME}/invite#mi_abc.def`, WELCOME)).toEqual(opens);
    expect(scan(`${HOME}/invite#mi_abc.def`, SIGNED_OUT)).toEqual(opens);
    expect(scan(`${HOME}/invite#mi_abc.def`, SIGNED_IN)).toEqual(opens);
    expect(scan("https://other.home/invite#mi_abc.def", SIGNED_IN)).toEqual({
      kind: "openInvite",
      invite: { server: "https://other.home", code: "mi_abc.def" },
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

  it("opens TV setup only when signed in with approval access", () => {
    const tvLink = `movies://set-up-tv?hosts=192.168.1.5&port=53211&key=${TV_KEY}`;
    const musicTvLink = `music://set-up-tv?hosts=10.0.0.7&port=51234&key=${TV_KEY}`;

    expect(scan(tvLink, SIGNED_IN)).toEqual({
      kind: "setUpTv",
      tv: { hosts: ["192.168.1.5"], port: 53211, key: TV_KEY },
    });
    expect(scan(musicTvLink, SIGNED_IN)).toEqual({
      kind: "setUpTv",
      tv: { hosts: ["10.0.0.7"], port: 51234, key: TV_KEY },
    });
    expect(scan(tvLink, WELCOME)).toEqual({
      kind: "say",
      message: "Sign in first to set up your Apple TV.",
    });
    expect(scan(tvLink, SIGNED_OUT)).toEqual({
      kind: "say",
      message: "Sign in first to set up your Apple TV.",
    });
    expect(scan(tvLink, LIMITED)).toEqual({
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
    expect(scan(`${HOME}/`, SIGNED_OUT)).toEqual({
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
