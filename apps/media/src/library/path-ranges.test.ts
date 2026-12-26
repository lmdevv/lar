import { describe, expect, it } from "vitest";

import { pathRanges } from "./path-ranges.ts";

describe("pathRanges", () => {
  it("covers every path once, in the core's code point order", () => {
    const paths = ["/m/b", "/m/\u{1F3B5}", "/m/Ａ", "/m/a", "/m/c"];
    const ranges = pathRanges(paths, 2);

    expect(ranges).toEqual([
      { from: undefined, to: "/m/c" },
      { from: "/m/c", to: "/m/\u{1F3B5}" },
      { from: "/m/\u{1F3B5}", to: undefined },
    ]);
  });
});
