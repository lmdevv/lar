import { Option } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_GUEST_STARTUP_BITRATE,
  HINT_TTL_MS,
  OBSERVE_PLAYING_MS,
  STEP_DOWN_STARTUP_BITRATE,
  StartupCeiling,
  UNCAPPED_THRESHOLD_BPS,
  decodeConnectionHint,
  encodeConnectionHint,
  hintFromSession,
  initialCeiling,
  qualityForCeiling,
  stepDownCeiling,
} from "./auto-start";
import type { ConnectionHint } from "./auto-start";

const NOW = 1_700_000_000_000;

describe("AutoStart constants", () => {
  it("exports the expected startup thresholds and durations", () => {
    expect(DEFAULT_GUEST_STARTUP_BITRATE).toBe(4_000_000);
    expect(STEP_DOWN_STARTUP_BITRATE).toBe(2_000_000);
    expect(UNCAPPED_THRESHOLD_BPS).toBe(10_000_000);
    expect(HINT_TTL_MS).toBe(30 * 60 * 1000);
    expect(OBSERVE_PLAYING_MS).toBe(30_000);
  });
});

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
    expect(decodeConnectionHint(null, NOW)).toBeNull();
    expect(decodeConnectionHint("", NOW)).toBeNull();
    expect(decodeConnectionHint("{not-json", NOW)).toBeNull();
    expect(decodeConnectionHint("[]", NOW)).toBeNull();
    expect(
      decodeConnectionHint(JSON.stringify({ kind: "unknown", expiresAtMs: NOW + 1000 }), NOW),
    ).toBeNull();

    // Expired at exact boundary and in the past.
    expect(
      decodeConnectionHint(encodeConnectionHint({ kind: "uncapped", expiresAtMs: NOW }), NOW),
    ).toBeNull();
    expect(
      decodeConnectionHint(encodeConnectionHint({ kind: "uncapped", expiresAtMs: NOW - 1 }), NOW),
    ).toBeNull();

    // Capped hints must carry a positive integer maxBitrate.
    expect(
      decodeConnectionHint(JSON.stringify({ kind: "capped", expiresAtMs: NOW + 10_000 }), NOW),
    ).toBeNull();
    expect(
      decodeConnectionHint(
        JSON.stringify({ kind: "capped", maxBitrate: 0, expiresAtMs: NOW + 10_000 }),
        NOW,
      ),
    ).toBeNull();
    expect(
      decodeConnectionHint(
        JSON.stringify({ kind: "capped", maxBitrate: -2_000_000, expiresAtMs: NOW + 10_000 }),
        NOW,
      ),
    ).toBeNull();
    expect(
      decodeConnectionHint(
        JSON.stringify({ kind: "capped", maxBitrate: 2_000_000.5, expiresAtMs: NOW + 10_000 }),
        NOW,
      ),
    ).toBeNull();

    // Non-finite current time never accepts a hint.
    expect(
      decodeConnectionHint(
        encodeConnectionHint({ kind: "uncapped", expiresAtMs: NOW + 10_000 }),
        Number.NaN,
      ),
    ).toBeNull();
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

describe("initialCeiling", () => {
  it("starts household sessions uncapped regardless of hints", () => {
    const cappedHint: ConnectionHint = {
      kind: "capped",
      maxBitrate: STEP_DOWN_STARTUP_BITRATE,
      expiresAtMs: NOW + HINT_TTL_MS,
    };

    expect(initialCeiling({ guest: false, hint: null, nowMs: NOW })).toStrictEqual(
      StartupCeiling.Uncapped(),
    );
    expect(initialCeiling({ guest: false, hint: cappedHint, nowMs: NOW })).toStrictEqual(
      StartupCeiling.Uncapped(),
    );
  });

  it("caps first-visit guests and guests with expired hints at the default guest bitrate", () => {
    expect(initialCeiling({ guest: true, hint: null, nowMs: NOW })).toStrictEqual(
      StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }),
    );
    expect(
      initialCeiling({
        guest: true,
        hint: { kind: "uncapped", expiresAtMs: NOW },
        nowMs: NOW,
      }),
    ).toStrictEqual(StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }));
  });

  it("honors valid unexpired hints for guests", () => {
    expect(
      initialCeiling({
        guest: true,
        hint: { kind: "uncapped", expiresAtMs: NOW + 1_000 },
        nowMs: NOW,
      }),
    ).toStrictEqual(StartupCeiling.Uncapped());

    expect(
      initialCeiling({
        guest: true,
        hint: { kind: "capped", maxBitrate: 6_000_000, expiresAtMs: NOW + 1_000 },
        nowMs: NOW,
      }),
    ).toStrictEqual(StartupCeiling.Capped({ maxBitrate: 6_000_000 }));
  });
});

describe("stepDownCeiling", () => {
  it("steps down uncapped and higher capped ceilings to STEP_DOWN_STARTUP_BITRATE", () => {
    expect(stepDownCeiling(StartupCeiling.Uncapped())).toStrictEqual(
      StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }),
    );
    expect(stepDownCeiling(StartupCeiling.Uncapped(), 1080)).toStrictEqual(
      StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }),
    );
    expect(
      stepDownCeiling(StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }), 720),
    ).toStrictEqual(StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }));
  });

  it("returns null when already at or below 480p or STEP_DOWN_STARTUP_BITRATE", () => {
    expect(stepDownCeiling(StartupCeiling.Uncapped(), 480)).toBeNull();
    expect(
      stepDownCeiling(StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }), 360),
    ).toBeNull();
    expect(
      stepDownCeiling(StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }), 1080),
    ).toBeNull();
    expect(stepDownCeiling(StartupCeiling.Capped({ maxBitrate: 1_000_000 }), 720)).toBeNull();
  });
});

describe("qualityForCeiling", () => {
  it("returns none for Uncapped and a bitrate-only cap with no maxHeight for Capped", () => {
    expect(qualityForCeiling(StartupCeiling.Uncapped())).toStrictEqual(Option.none());

    const capped = qualityForCeiling(
      StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }),
    );

    expect(Option.isSome(capped)).toBe(true);

    if (Option.isSome(capped)) {
      expect(capped.value).toStrictEqual({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE });
      expect("maxHeight" in capped.value).toBe(false);
    }
  });
});

describe("hintFromSession", () => {
  it("prefers the media service connection limit, clamping low values to 1 Mbps and promoting >= 10 Mbps to uncapped", () => {
    expect(
      hintFromSession({
        nowMs: NOW,
        observedBps: 20_000_000,
        deliveredMode: "transcode-qsv",
        deliveredHeight: 1080,
        ceiling: StartupCeiling.Uncapped(),
        connectionLimitBps: 6_000_000,
      }),
    ).toStrictEqual({
      kind: "capped",
      maxBitrate: 6_000_000,
      expiresAtMs: NOW + HINT_TTL_MS,
    });

    expect(
      hintFromSession({
        nowMs: NOW,
        deliveredMode: "transcode-software",
        deliveredHeight: 480,
        ceiling: StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }),
        connectionLimitBps: 500_000,
      }),
    ).toStrictEqual({
      kind: "capped",
      maxBitrate: 1_000_000,
      expiresAtMs: NOW + HINT_TTL_MS,
    });

    expect(
      hintFromSession({
        nowMs: NOW,
        deliveredMode: "transcode-qsv",
        deliveredHeight: 1080,
        ceiling: StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }),
        connectionLimitBps: UNCAPPED_THRESHOLD_BPS,
      }),
    ).toStrictEqual({
      kind: "uncapped",
      expiresAtMs: NOW + HINT_TTL_MS,
    });
  });

  it("promotes sessions with fast observed bandwidth to uncapped", () => {
    expect(
      hintFromSession({
        nowMs: NOW,
        observedBps: UNCAPPED_THRESHOLD_BPS,
        deliveredMode: "transcode-qsv",
        deliveredHeight: 720,
        ceiling: StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }),
      }),
    ).toStrictEqual({
      kind: "uncapped",
      expiresAtMs: NOW + HINT_TTL_MS,
    });
  });

  it("preserves a capped ceiling unless direct-playing a sub-720p original file", () => {
    expect(
      hintFromSession({
        nowMs: NOW,
        observedBps: null,
        deliveredMode: "direct",
        deliveredHeight: 480,
        ceiling: StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }),
      }),
    ).toBeNull();

    expect(
      hintFromSession({
        nowMs: NOW,
        observedBps: 5_000_000,
        deliveredMode: "direct",
        deliveredHeight: 720,
        ceiling: StartupCeiling.Capped({ maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE }),
      }),
    ).toStrictEqual({
      kind: "capped",
      maxBitrate: DEFAULT_GUEST_STARTUP_BITRATE,
      expiresAtMs: NOW + HINT_TTL_MS,
    });

    expect(
      hintFromSession({
        nowMs: NOW,
        deliveredMode: "transcode-qsv",
        deliveredHeight: 480,
        ceiling: StartupCeiling.Capped({ maxBitrate: STEP_DOWN_STARTUP_BITRATE }),
      }),
    ).toStrictEqual({
      kind: "capped",
      maxBitrate: STEP_DOWN_STARTUP_BITRATE,
      expiresAtMs: NOW + HINT_TTL_MS,
    });
  });

  it("records uncapped for uncapped sessions at 720p or above, and null below 720p", () => {
    expect(
      hintFromSession({
        nowMs: NOW,
        deliveredMode: "direct",
        deliveredHeight: 1080,
        ceiling: StartupCeiling.Uncapped(),
      }),
    ).toStrictEqual({
      kind: "uncapped",
      expiresAtMs: NOW + HINT_TTL_MS,
    });

    expect(
      hintFromSession({
        nowMs: NOW,
        deliveredMode: "direct",
        deliveredHeight: 480,
        ceiling: StartupCeiling.Uncapped(),
      }),
    ).toBeNull();
  });
});
