import { describe, expect, it } from "vitest";

import { photo } from "@/timeline/collections.testing";
import type { MonthTiles } from "@/timeline/tile";
import { withoutSpares } from "./spares";

const loaded = (count: number): MonthTiles => ({
  tiles: Array.from({ length: count }, (_, index) => photo({ id: String(index) })),
  done: true,
});

describe("letting go of tiles", () => {
  it("drops the months loaded longest ago that no want names", () => {
    const tiles = new Map([
      ["2024-07", loaded(6000)],
      ["2024-06", loaded(6000)],
      ["2024-05", loaded(6000)],
    ]);

    const kept = withoutSpares(tiles, [{ month: "2024-07", count: 1 }]);

    expect([...kept.keys()]).toEqual(["2024-07", "2024-05"]);
    expect(withoutSpares(kept, [])).not.toBe(kept);
    expect(withoutSpares(kept, [{ month: "2024-07", count: 1 }])).toBe(kept);
  });

  it("keeps a few small months that no want names, the last loaded", () => {
    const names = Array.from({ length: 60 }, (_, index) => `m${index}`);
    const kept = [...withoutSpares(new Map(names.map((name) => [name, loaded(3)])), []).keys()];

    expect(kept.length).toBeGreaterThan(2);
    expect(kept.length).toBeLessThan(10);
    expect(kept).toEqual(names.slice(-kept.length));
  });

  it("keeps a month that turned out empty, which would be asked for again", () => {
    const tiles = new Map([
      ["2024-07", loaded(0)],
      ["2024-06", loaded(12_000)],
    ]);

    expect([...withoutSpares(tiles, []).keys()]).toEqual(["2024-07"]);
  });
});
