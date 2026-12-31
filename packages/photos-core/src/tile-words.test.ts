import { describe, expect, it } from "vitest";

import { momentTitle } from "./dates";
import { photo } from "./testing/collections";
import { lengthOf, nameOfTile } from "./tile-words";

describe("a tile's words", () => {
  it("writes a video's length as players do", () => {
    expect(lengthOf(400)).toBe("0:00");
    expect(lengthOf(7000)).toBe("0:07");
    expect(lengthOf(750_000)).toBe("12:30");
    expect(lengthOf(3_723_000)).toBe("1:02:03");
  });

  it("names what a tile is, when it was taken, and what is wrong with it", () => {
    const one = photo({ id: "a" });
    // In whichever language the tests run.
    const moment = momentTitle(one.takenAt);

    expect(moment).toContain(new Intl.NumberFormat(undefined, { useGrouping: false }).format(2024));
    expect(nameOfTile(one)).toBe(`Photo, ${moment}`);

    expect(nameOfTile({ ...one, kind: "video", durationMs: 12_000, favorite: true })).toBe(
      `Favorite video, 0:12, ${moment}`,
    );

    expect(nameOfTile({ ...one, live: true })).toBe(`Live Photo, ${moment}`);
    expect(nameOfTile({ ...one, live: true, favorite: true })).toBe(
      `Favorite Live Photo, ${moment}`,
    );
    expect(nameOfTile(photo({ id: "c", state: "processing" }))).toMatch(/, not ready yet$/u);
    expect(nameOfTile(photo({ id: "d", state: "failed" }))).toMatch(/, can't be shown$/u);
  });
});
