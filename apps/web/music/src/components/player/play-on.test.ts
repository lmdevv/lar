import { describe, expect, it } from "vitest";

import { chooseSurface } from "./play-on";

describe("chooseSurface", () => {
  it("opens the popover with a speaker button, and the dialog without one", () => {
    expect(chooseSurface({ popoverMounted: true, nowPlayingOpen: false })).toBe("popover");
    expect(chooseSurface({ popoverMounted: false, nowPlayingOpen: false })).toBe("dialog");
  });

  it("opens the dialog over Now Playing, which covers the speaker button", () => {
    expect(chooseSurface({ popoverMounted: true, nowPlayingOpen: true })).toBe("dialog");
  });
});
