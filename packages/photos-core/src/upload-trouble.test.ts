import { describe, expect, it } from "vitest";

import { UPLOAD_REASONS, whyOf } from "./upload-trouble";
import troubles from "./upload-troubles.json" with { type: "json" };
import { NOT_UPLOADED } from "./upload-words";

describe("why a phone did not upload a photo", () => {
  it("has words for every reason of the native sender, and none beside", () => {
    expect(new Set(UPLOAD_REASONS)).toEqual(new Set(Object.keys(troubles)));
  });

  it("is said in the server's words where it gave some", () => {
    expect(whyOf("refused", "You have no room left")).toBe("You have no room left.");
    expect(whyOf("empty", null)).toBe(NOT_UPLOADED.empty);
  });
});
