import { describe, expect, it } from "vitest";

import { cn } from "./utils";

describe("cn", () => {
  it("keeps a border colour beside a token width on one side", () => {
    expect(cn("border-b-hairline border-border", "border-b-field")).toBe(
      "border-border border-b-field",
    );
  });
});
