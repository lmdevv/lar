import { describe, expect, it } from "vitest";

import { formatUserCode, readScannedCode } from "./scanned-code";

/** An app's invite parser: the code after `/invite#`. */
const inviteCode = (text: string): string | null =>
  /\/invite#(?<code>.+)$/u.exec(text)?.[1] ?? null;

const read = (data: string) => readScannedCode(data, inviteCode);

describe("formatUserCode", () => {
  it("formats exactly eight code characters and refuses any other count", () => {
    expect(formatUserCode("hd5r5gtl")).toBe("HD5R-5GTL");
    expect(formatUserCode(" hd5r 5gtl ")).toBe("HD5R-5GTL");
    expect(formatUserCode("hd5r5gt")).toBeNull();
    expect(formatUserCode("HD5R-5GTL-ZZ")).toBeNull();
  });
});

describe("readScannedCode", () => {
  it("reads an invite link before anything else, though it is an address too", () => {
    expect(read("https://cinema.home/invite#mi_abc.def")).toEqual({
      kind: "invite",
      invite: "mi_abc.def",
    });
    expect(read("  https://cinema.home/invite#mi_abc.def\n")).toEqual({
      kind: "invite",
      invite: "mi_abc.def",
    });
  });

  it("reads a device's code and the server from its approval link", () => {
    expect(read("https://cinema.home/device?code=HD5R-5GTL")).toEqual({
      kind: "device",
      userCode: "HD5R-5GTL",
      server: "https://cinema.home",
    });
    expect(read("http://192.168.1.20:8080/device/?code=hd5r5gtl")).toEqual({
      kind: "device",
      userCode: "HD5R-5GTL",
      server: "http://192.168.1.20:8080",
    });
    expect(read("https://cinema.home/device?x=1&code=HD5R%2D5GTL#top")).toEqual({
      kind: "device",
      userCode: "HD5R-5GTL",
      server: "https://cinema.home",
    });
  });

  it("reads a bare device code with no server", () => {
    expect(read("  HD5R-5GTL\n")).toEqual({ kind: "device", userCode: "HD5R-5GTL", server: null });
    expect(read("hd5r5gtl")).toEqual({ kind: "device", userCode: "HD5R-5GTL", server: null });
  });

  it("never cuts a longer or broken device code to another", () => {
    expect(read("HD5R-5GTL-ZZ")).toEqual({ kind: "unknown" });
    expect(read("https://cinema.home/device?code=SHORT")).toEqual({ kind: "unknown" });
    expect(read("https://cinema.home/device?code=HD5R-5GTL-ZZ")).toEqual({ kind: "unknown" });
    expect(read("https://cinema.home/device?code=%E0")).toEqual({ kind: "unknown" });
  });

  it("reads a server's address", () => {
    expect(read("https://cinema.home")).toEqual({ kind: "server", server: "https://cinema.home" });
    expect(read("http://192.168.1.20:8096/")).toEqual({
      kind: "server",
      server: "http://192.168.1.20:8096",
    });
  });

  it("reads nothing from text that is no invite, device code, or http address", () => {
    expect(read("WIFI:S:home;T:WPA;P:secret;;")).toEqual({ kind: "unknown" });
    expect(read("cinema.home")).toEqual({ kind: "unknown" });
    expect(read("ftp://cinema.home")).toEqual({ kind: "unknown" });
    expect(read("https://cinema.home/search?q=heat")).toEqual({ kind: "unknown" });
    expect(read("")).toEqual({ kind: "unknown" });
  });
});
