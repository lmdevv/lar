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
  it("parses every option id back to its speed", () => {
    expect(SPEED_OPTIONS.map((option) => parsePlaybackSpeed(option.id))).toStrictEqual([
      ...PLAYBACK_SPEEDS,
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

  it("parses a supported speed and rejects an unsupported one", () => {
    expect(parsePlaybackSpeed("1.5")).toBe(1.5);
    expect(parsePlaybackSpeed("1.75")).toBeUndefined();
  });

  it("formats speed labels and accessible button names", () => {
    expect(formatSpeed(1)).toBe("1×");
    expect(formatSpeed(1.5)).toBe("1.5×");
    expect(speedButtonLabel(1)).toBe("Playback speed");
    expect(speedButtonLabel(1.5)).toBe("Playback speed, 1.5×");
  });
});
