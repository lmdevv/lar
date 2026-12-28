import { Buffer } from "node:buffer";

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  filterLocalSetupHosts,
  formatTvSetupLink,
  isLocalSetupHost,
  isValidSetupKey,
  parseTvSetupLink,
  parseTvSetupParams,
  tvSetupRouteParams,
} from "./tv-setup-link";
import type { TvSetupScheme } from "./tv-setup-link";

const VALID_KEY = Buffer.alloc(32, 0xab).toString("base64url");

describe("tv-setup-link", () => {
  it("parses both movies:// and music:// setup links", () => {
    const movies = `movies://set-up-tv?hosts=192.168.1.5,10.0.0.7&port=53211&key=${VALID_KEY}`;
    const music = `  music://set-up-tv?hosts=172.16.0.4,169.254.1.9&port=8443&key=${VALID_KEY}\n`;

    expect(parseTvSetupLink(movies)).toEqual({
      hosts: ["192.168.1.5", "10.0.0.7"],
      port: 53211,
      key: VALID_KEY,
    });

    expect(parseTvSetupLink(music)).toEqual({
      hosts: ["172.16.0.4", "169.254.1.9"],
      port: 8443,
      key: VALID_KEY,
    });
  });

  it("refuses public, loopback, hostname, and malformed hosts", () => {
    const refused = [
      "8.8.8.8",
      "1.1.1.1",
      "127.0.0.1",
      "0.0.0.0",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.1.1",
      "169.253.1.1",
      "10.0.0.256",
      "010.0.0.1",
      "apple-tv.local",
      "[::1]",
      "",
    ];

    for (const host of refused) {
      expect(isLocalSetupHost(host)).toBe(false);
      expect(
        parseTvSetupLink(`movies://set-up-tv?hosts=${host}&port=53211&key=${VALID_KEY}`),
      ).toBeNull();
    }
  });

  it("refuses more than 4 hosts", () => {
    expect(
      parseTvSetupLink(
        `movies://set-up-tv?hosts=10.0.0.1,10.0.0.2,10.0.0.3,10.0.0.4,10.0.0.5&port=53211&key=${VALID_KEY}`,
      ),
    ).toBeNull();

    expect(
      parseTvSetupLink(
        `movies://set-up-tv?hosts=10.0.0.1,10.0.0.1,10.0.0.1,10.0.0.1,10.0.0.1&port=53211&key=${VALID_KEY}`,
      ),
    ).toBeNull();
  });

  it("refuses bad ports", () => {
    for (const port of ["0", "65536", "08080", "-1", "abc", ""]) {
      expect(
        parseTvSetupLink(`movies://set-up-tv?hosts=192.168.1.5&port=${port}&key=${VALID_KEY}`),
      ).toBeNull();
    }
  });

  it("refuses keys that are not exactly 32 bytes in unpadded base64url", () => {
    const shortKey = Buffer.alloc(31, 1).toString("base64url");
    const longKey = Buffer.alloc(33, 1).toString("base64url");
    const paddedKey = `${VALID_KEY}=`;
    const nonCanonicalLastChar = `${VALID_KEY.slice(0, 42)}B`;

    for (const key of [shortKey, longKey, paddedKey, nonCanonicalLastChar, "", "not-a-key"]) {
      expect(isValidSetupKey(key)).toBe(false);
      expect(
        parseTvSetupLink(`movies://set-up-tv?hosts=192.168.1.5&port=53211&key=${key}`),
      ).toBeNull();
    }
  });

  it("refuses non-setup schemes, missing or duplicate parameters, and malformed escapes", () => {
    expect(
      parseTvSetupLink(`https://set-up-tv?hosts=192.168.1.5&port=53211&key=${VALID_KEY}`),
    ).toBeNull();
    expect(parseTvSetupLink(`movies://set-up-tv?hosts=192.168.1.5&port=53211`)).toBeNull();
    expect(
      parseTvSetupLink(
        `movies://set-up-tv?hosts=192.168.1.5&hosts=10.0.0.1&port=53211&key=${VALID_KEY}`,
      ),
    ).toBeNull();
    expect(
      parseTvSetupLink(`movies://set-up-tv?hosts=192.168.1.5&port=53211&key=${VALID_KEY}&extra=1`),
    ).toBeNull();
    expect(parseTvSetupLink(`movies://set-up-tv?hosts=%E0&port=53211&key=${VALID_KEY}`)).toBeNull();
  });

  it("parses /set-up-tv route params directly", () => {
    expect(
      parseTvSetupParams({
        hosts: "192.168.1.5,10.0.0.7",
        port: "53211",
        key: VALID_KEY,
      }),
    ).toEqual({
      hosts: ["192.168.1.5", "10.0.0.7"],
      port: 53211,
      key: VALID_KEY,
    });

    expect(
      parseTvSetupParams({
        hosts: ["192.168.1.5"],
        port: ["53211"],
        key: [VALID_KEY],
      }),
    ).toEqual({
      hosts: ["192.168.1.5"],
      port: 53211,
      key: VALID_KEY,
    });

    expect(parseTvSetupParams({ hosts: "8.8.8.8", port: "53211", key: VALID_KEY })).toBeNull();
  });

  it("filters local hosts, deduplicates, and caps at 4", () => {
    expect(
      filterLocalSetupHosts([
        "8.8.8.8",
        "127.0.0.1",
        "192.168.1.5",
        "192.168.1.5",
        "10.0.0.1",
        "172.20.1.2",
        "169.254.2.3",
        "10.0.0.9",
      ]),
    ).toEqual(["192.168.1.5", "10.0.0.1", "172.20.1.2", "169.254.2.3"]);
  });

  it("round-trips valid setup links and route params across arbitrary inputs", async () => {
    const octet = fc.integer({ min: 0, max: 255 });

    const privateHost = fc.oneof(
      fc.tuple(octet, octet, octet).map(([b, c, d]) => `10.${b}.${c}.${d}`),
      fc
        .tuple(fc.integer({ min: 16, max: 31 }), octet, octet)
        .map(([b, c, d]) => `172.${b}.${c}.${d}`),
      fc.tuple(octet, octet).map(([c, d]) => `192.168.${c}.${d}`),
      fc.tuple(octet, octet).map(([c, d]) => `169.254.${c}.${d}`),
    );

    const schemeArb = fc.constantFrom<TvSetupScheme>("movies", "music");
    const hostsArb = fc.uniqueArray(privateHost, { minLength: 1, maxLength: 4 });
    const portArb = fc.integer({ min: 1, max: 65535 });

    const keyArb = fc
      .uint8Array({ minLength: 32, maxLength: 32 })
      .map((bytes) => Buffer.from(bytes).toString("base64url"));

    await fc.assert(
      fc.property(schemeArb, hostsArb, portArb, keyArb, (scheme, hosts, port, key) => {
        const link = { hosts, port, key };
        const formatted = formatTvSetupLink(scheme, link);

        expect(parseTvSetupLink(formatted)).toEqual(link);
        expect(parseTvSetupParams(tvSetupRouteParams(link))).toEqual(link);
      }),
    );
  });
});
