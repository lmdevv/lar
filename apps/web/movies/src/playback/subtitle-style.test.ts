import { describe, expect, it } from "vitest";

import { DEFAULT_SUBTITLE_STYLE, subtitleStyleAttributes } from "./subtitle-style";

describe("subtitleStyleAttributes", () => {
  it("falls back to the default style when missing", () => {
    expect(subtitleStyleAttributes(undefined)).toStrictEqual({
      "data-subtitle-size": DEFAULT_SUBTITLE_STYLE.size,
      "data-subtitle-color": DEFAULT_SUBTITLE_STYLE.color,
      "data-subtitle-backdrop": DEFAULT_SUBTITLE_STYLE.backdrop,
    });
    expect(subtitleStyleAttributes(null)).toStrictEqual({
      "data-subtitle-size": "medium",
      "data-subtitle-color": "white",
      "data-subtitle-backdrop": "shadow",
    });
  });

  it("maps every size, color, and backdrop combination to data attributes", () => {
    expect(
      subtitleStyleAttributes({ size: "large", color: "yellow", backdrop: "box" }),
    ).toStrictEqual({
      "data-subtitle-size": "large",
      "data-subtitle-color": "yellow",
      "data-subtitle-backdrop": "box",
    });

    expect(
      subtitleStyleAttributes({ size: "small", color: "white", backdrop: "none" }),
    ).toStrictEqual({
      "data-subtitle-size": "small",
      "data-subtitle-color": "white",
      "data-subtitle-backdrop": "none",
    });
  });
});
