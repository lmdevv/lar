import { describe, expect, it } from "vitest";

import { SPEEDS, speedLabel } from "./speed";

describe("speed", () => {
  it("lists the offered playback speeds in order with multiplication labels", () => {
    expect(SPEEDS).toStrictEqual([0.5, 0.75, 1, 1.25, 1.5, 2]);
    expect(SPEEDS.map(speedLabel)).toStrictEqual(["0.5×", "0.75×", "1×", "1.25×", "1.5×", "2×"]);
  });
});
