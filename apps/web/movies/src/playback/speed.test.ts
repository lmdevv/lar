import { describe, expect, it } from "vitest";

import {
  NORMAL_SPEED,
  PLAYBACK_SPEEDS,
  SPEED_OPTIONS,
  clampPlaybackSpeed,
  formatSpeed,
  parsePlaybackSpeed,
  speedButtonLabel,
} from "./speed";

describe("playback speed helpers", () => {
  it("exposes the supported 0.5x-2x speeds and options", () => {
    expect(PLAYBACK_SPEEDS).toStrictEqual([0.5, 0.75, 1, 1.25, 1.5, 2]);
    expect(SPEED_OPTIONS).toStrictEqual([
      { id: "0.5", label: "0.5×" },
      { id: "0.75", label: "0.75×" },
      { id: "1", label: "1×" },
      { id: "1.25", label: "1.25×" },
      { id: "1.5", label: "1.5×" },
      { id: "2", label: "2×" },
    ]);
  });

  it("clamps rates to [0.5, 2] and falls back to 1 for non-finite input", () => {
    expect(clampPlaybackSpeed(0.1)).toBe(0.5);
    expect(clampPlaybackSpeed(0.5)).toBe(0.5);
    expect(clampPlaybackSpeed(1.25)).toBe(1.25);
    expect(clampPlaybackSpeed(2)).toBe(2);
    expect(clampPlaybackSpeed(4)).toBe(2);
    expect(clampPlaybackSpeed(Number.NaN)).toBe(NORMAL_SPEED);
    expect(clampPlaybackSpeed(Number.POSITIVE_INFINITY)).toBe(NORMAL_SPEED);
  });

  it("parses supported speed strings and rejects unknown values", () => {
    expect(parsePlaybackSpeed("0.5")).toBe(0.5);
    expect(parsePlaybackSpeed("1")).toBe(1);
    expect(parsePlaybackSpeed("1.5")).toBe(1.5);
    expect(parsePlaybackSpeed("1.75")).toBeUndefined();
    expect(parsePlaybackSpeed("3")).toBeUndefined();
    expect(parsePlaybackSpeed("fast")).toBeUndefined();
  });

  it("formats speed labels and accessible button names", () => {
    expect(formatSpeed(1)).toBe("1×");
    expect(formatSpeed(1.5)).toBe("1.5×");
    expect(speedButtonLabel(1)).toBe("Playback speed");
    expect(speedButtonLabel(1.5)).toBe("Playback speed, 1.5×");
  });
});
