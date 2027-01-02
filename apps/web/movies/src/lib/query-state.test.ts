import { describe, expect, it } from "vitest";

import { orSkip } from "./query-state";

describe("orSkip", () => {
  it("passes arguments on, and waits without them", () => {
    expect(orSkip({ query: "up" })).toEqual([{ query: "up" }]);
    expect(orSkip(null)).toEqual(["skip"]);
  });
});
