import type { TvSessionPhase } from "@lar-media/mobile-core/shared-device";
import { describe, expect, it } from "vitest";

import { parseTvEventType } from "./remote-events";
import { settledTvPhase } from "./session-phase";
import type { SettledTvPhase } from "./session-phase";
import {
  appendCodeDigit,
  backspaceCodeDigit,
  isValidUnlockCode,
  UNLOCK_CODE_MAX_LENGTH,
  UNLOCK_CODE_MIN_LENGTH,
} from "./unlock-code";

const server = {
  mediaUrl: "https://lar.local",
  convexUrl: "https://lar.local/convex",
  moviesUrl: "https://lar.local/movies",
};

describe("parseTvEventType", () => {
  it("maps tvOS remote event types to canonical actions", () => {
    expect(parseTvEventType("playPause")).toBe("playPause");
    expect(parseTvEventType("menu")).toBe("menu");
    expect(parseTvEventType("left")).toBe("left");
    expect(parseTvEventType("right")).toBe("right");
    expect(parseTvEventType("up")).toBe("up");
    expect(parseTvEventType("down")).toBe("down");
    expect(parseTvEventType("select")).toBe("select");
  });

  it("ignores focus navigation and unknown events", () => {
    expect(parseTvEventType("focus")).toBeNull();
    expect(parseTvEventType("blur")).toBeNull();
    expect(parseTvEventType(undefined)).toBeNull();
  });
});

describe("unlock-code buffer", () => {
  it("appends digits up to 7, ignores non-digits, and supports 4-to-7 digit codes", () => {
    expect(UNLOCK_CODE_MIN_LENGTH).toBe(4);
    expect(UNLOCK_CODE_MAX_LENGTH).toBe(7);
    expect(isValidUnlockCode("123")).toBe(false);
    expect(isValidUnlockCode("1234")).toBe(true);
    expect(isValidUnlockCode("123456")).toBe(true);
    expect(isValidUnlockCode("1234567")).toBe(true);
    expect(isValidUnlockCode("12345678")).toBe(false);

    let code = "";

    code = appendCodeDigit(code, "1");
    code = appendCodeDigit(code, "a");
    code = appendCodeDigit(code, "2");
    code = appendCodeDigit(code, "3");
    code = appendCodeDigit(code, "4");
    expect(code).toBe("1234");
    expect(isValidUnlockCode(code)).toBe(true);

    code = appendCodeDigit(code, "5");
    code = appendCodeDigit(code, "6");
    code = appendCodeDigit(code, "7");
    expect(code).toBe("1234567");
    expect(appendCodeDigit(code, "8")).toBe("1234567");
    expect(backspaceCodeDigit(code)).toBe("123456");
    expect(backspaceCodeDigit("")).toBe("");
  });
});

describe("settledTvPhase", () => {
  it("keeps signedOut mounted through loading transitions during QR approval and enrollment", () => {
    const signedOut: SettledTvPhase = { kind: "signedOut", server };
    const loading: TvSessionPhase = { kind: "loading", server };
    const unreachable: TvSessionPhase = { kind: "unreachable", server };

    expect(settledTvPhase<TvSessionPhase>(loading, null)).toBeNull();
    expect(settledTvPhase<TvSessionPhase>(signedOut, null)).toEqual(signedOut);
    expect(settledTvPhase<TvSessionPhase>(loading, signedOut)).toEqual(signedOut);
    expect(settledTvPhase<TvSessionPhase>(unreachable, signedOut)).toEqual(signedOut);
  });

  it("advances settled phase when moving to another settled route phase", () => {
    const disconnected: SettledTvPhase = { kind: "disconnected" };
    const signedOut: SettledTvPhase = { kind: "signedOut", server };

    expect(settledTvPhase<TvSessionPhase>(signedOut, disconnected)).toEqual(signedOut);
    expect(settledTvPhase<TvSessionPhase>(disconnected, signedOut)).toEqual(disconnected);
  });

  it("drops a previous ready phase immediately when auth signs out during transient loading", () => {
    type KindOnly =
      | { readonly kind: "loading" }
      | { readonly kind: "signedOut" }
      | { readonly kind: "ready" };

    const loading: KindOnly = { kind: "loading" };
    const signedOut = { kind: "signedOut" as const };
    const ready = { kind: "ready" as const };

    // Signing out while picker reloads must not keep a ready stack mounted, while signedOut stays.
    expect(settledTvPhase<KindOnly>(loading, signedOut, false)).toEqual(signedOut);
    expect(settledTvPhase<KindOnly>(loading, ready, true)).toBe(ready);
    expect(settledTvPhase<KindOnly>(loading, ready, false)).toBeNull();
  });
});
