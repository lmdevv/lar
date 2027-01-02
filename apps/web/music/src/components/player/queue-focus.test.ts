import { describe, expect, it } from "vitest";

import { FOCUS_WINDOW_MS, focusMove } from "./queue-focus";

const removal = { position: 1, trackId: "b", landedAt: 10_000 };

describe("focusMove", () => {
  it("moves focus once the removed song is gone from the list", () => {
    expect(focusMove(removal, { now: 10_100, trackIds: ["a", "c"], focusFree: true })).toBe("move");
  });

  it("waits while the list still shows the song, even if it changed for another reason", () => {
    expect(
      focusMove(removal, { now: 10_100, trackIds: ["a", "b", "c", "d"], focusFree: true }),
    ).toBe("wait");
  });

  it("drops a move that comes too late or would take focus from elsewhere", () => {
    expect(
      focusMove(removal, {
        now: 10_000 + FOCUS_WINDOW_MS + 1,
        trackIds: ["a", "c"],
        focusFree: true,
      }),
    ).toBe("drop");
    expect(focusMove(removal, { now: 10_100, trackIds: ["a", "c"], focusFree: false })).toBe(
      "drop",
    );
  });
});
