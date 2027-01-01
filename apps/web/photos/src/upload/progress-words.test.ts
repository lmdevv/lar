import { describe, expect, it } from "vitest";

import { reasonsOf } from "./progress-words";

describe("the reasons that files were not uploaded for", () => {
  it("name the files of each reason, and count those beyond", () => {
    const names = Array.from({ length: 50 }, (_, index) => `${index}.jpg`);

    const reasons = reasonsOf({
      failures: [
        { why: "Full.", again: true, count: 1050, names },
        { why: "Empty.", again: false, count: 1, names: ["a.jpg"] },
      ],
      leftOut: { count: 1, names: ["notes.txt"] },
    });

    expect(reasons).toEqual([
      { why: "Full.", names, more: "and 1,000 more" },
      { why: "Empty.", names: ["a.jpg"], more: null },
      { why: "Lar doesn't take files of this kind.", names: ["notes.txt"], more: null },
    ]);
    expect(reasonsOf({ failures: [], leftOut: { count: 0, names: [] } })).toEqual([]);
  });
});
