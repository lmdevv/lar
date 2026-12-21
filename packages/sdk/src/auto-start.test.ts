import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  decodeConnectionHint,
  encodeConnectionHint,
  hintFromSession,
  initialCeiling,
  stepDownCeiling,
} from "./auto-start";
import type { ConnectionHint } from "./auto-start";

const NOW = 1_700_000_000_000;

const HINT_TTL_MS = 30 * 60 * 1000;

describe("ConnectionHint serialization", () => {
  it("round-trips valid capped and uncapped hints while unexpired", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.record(
            {
              kind: fc.constant("capped" as const),
              maxBitrate: fc.integer({ min: 1, max: 100_000_000 }),
              expiresAtMs: fc.integer({ min: NOW + 1, max: NOW + HINT_TTL_MS * 10 }),
            },
            { noNullPrototype: true },
          ),
          fc.record(
            {
              kind: fc.constant("uncapped" as const),
              expiresAtMs: fc.integer({ min: NOW + 1, max: NOW + HINT_TTL_MS * 10 }),
            },
            { noNullPrototype: true },
          ),
        ),
        (hint: ConnectionHint) => {
          const encoded = encodeConnectionHint(hint);
          const decoded = decodeConnectionHint(encoded, NOW);

          expect(decoded).toStrictEqual(hint);
        },
      ),
    );
  });

  it("rejects null, malformed JSON, expired hints, and invalid capped payloads", () => {
    const capped = { kind: "capped", expiresAtMs: NOW + 1 };

    for (const raw of [
      null,
      "",
      "{not-json",
      "[]",
      JSON.stringify({ kind: "unknown", expiresAtMs: NOW + 1 }),
      JSON.stringify({ kind: "uncapped", expiresAtMs: NOW }),
      JSON.stringify({ kind: "uncapped", expiresAtMs: NOW - 1 }),
      ...[undefined, 0, -2_000_000, 2_000_000.5].map((maxBitrate) =>
        JSON.stringify({ ...capped, maxBitrate }),
      ),
    ])
      expect(decodeConnectionHint(raw, NOW), raw ?? "missing").toBeNull();
    const valid = encodeConnectionHint({ kind: "uncapped", expiresAtMs: NOW + 1 });
    expect(decodeConnectionHint(valid, Number.NaN)).toBeNull();
  });

  it("strips extra fields so hints never retain identity, link, or title data", () => {
    const raw = JSON.stringify({
      kind: "uncapped",
      expiresAtMs: NOW + 10_000,
      userId: "u1",
      guestLink: "secret",
      title: "Movie",
    });

    expect(decodeConnectionHint(raw, NOW)).toStrictEqual({
      kind: "uncapped",
      expiresAtMs: NOW + 10_000,
    });
  });
});

const firstVisit = { maxBitrate: 4_000_000 };

const lower = { maxBitrate: 2_000_000 };

describe("Auto startup", () => {
  const start = (guest: boolean, hint: ConnectionHint | null) =>
    initialCeiling({ guest, hint, nowMs: NOW });

  const capped = { kind: "capped", maxBitrate: 6_000_000, expiresAtMs: NOW + 1 } as const;

  it("leaves household streams uncapped even with a guest hint", () => {
    expect(start(false, null)).toBeUndefined();
    expect(start(false, capped)).toBeUndefined();
  });

  it("uses 4 Mbps until a guest has a fresh hint", () => {
    expect(start(true, null)).toStrictEqual(firstVisit);
    expect(start(true, { kind: "uncapped", expiresAtMs: NOW })).toStrictEqual(firstVisit);
    expect(start(true, { kind: "uncapped", expiresAtMs: NOW + 1 })).toBeUndefined();
    expect(start(true, capped)).toStrictEqual({ maxBitrate: 6_000_000 });
  });

  it("offers a bitrate-only step down until delivery reaches 480p or 2 Mbps", () => {
    expect(stepDownCeiling(undefined)).toStrictEqual(lower);
    expect(stepDownCeiling(undefined, 1080)).toStrictEqual(lower);
    expect(stepDownCeiling(firstVisit, 720)).toStrictEqual(lower);
    expect(stepDownCeiling(undefined, 480)).toBeNull();
    expect(stepDownCeiling(firstVisit, 360)).toBeNull();
    expect(stepDownCeiling(lower, 1080)).toBeNull();
    expect(stepDownCeiling({ maxBitrate: 1_000_000 }, 720)).toBeNull();
  });
});

describe("hintFromSession", () => {
  const session = {
    nowMs: NOW,
    deliveredMode: "transcode-qsv",
    deliveredHeight: 1080,
    ceiling: firstVisit,
  } as const;

  const expiresAtMs = NOW + HINT_TTL_MS;
  const uncapped = { kind: "uncapped", expiresAtMs };
  const capped = (maxBitrate: number) => ({ kind: "capped", maxBitrate, expiresAtMs });

  const withLimit = (connectionLimitBps: number) =>
    hintFromSession({ ...session, connectionLimitBps, observedBps: 20_000_000 });

  it("prefers a server limit to observed throughput, with a 1 Mbps floor", () => {
    expect(withLimit(6_000_000)).toStrictEqual(capped(6_000_000));
    expect(withLimit(500_000)).toStrictEqual(capped(1_000_000));
    expect(withLimit(10_000_000)).toStrictEqual(uncapped);
  });

  it("removes the cap at 10 Mbps of observed throughput", () => {
    expect(hintFromSession({ ...session, observedBps: 9_999_999 })).toStrictEqual(
      capped(4_000_000),
    );
    expect(hintFromSession({ ...session, observedBps: 10_000_000 })).toStrictEqual(uncapped);
  });

  it("keeps an encode budget but infers nothing from a small direct play", () => {
    const direct = { ...session, deliveredMode: "direct", deliveredHeight: 480 } as const;
    expect(hintFromSession(direct)).toBeNull();
    expect(
      hintFromSession({ ...direct, deliveredHeight: 720, observedBps: 5_000_000 }),
    ).toStrictEqual(capped(4_000_000));
    expect(hintFromSession({ ...session, deliveredHeight: 480, ceiling: lower })).toStrictEqual(
      capped(2_000_000),
    );
    expect(hintFromSession({ ...direct, ceiling: undefined })).toBeNull();
    expect(hintFromSession({ ...direct, ceiling: undefined, deliveredHeight: 1080 })).toStrictEqual(
      uncapped,
    );
  });
});
