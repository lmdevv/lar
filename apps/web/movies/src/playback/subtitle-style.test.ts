import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_SUBTITLE_STYLE,
  SUBTITLE_FONT_SCALES,
  subtitleFontSizeCss,
  subtitleFontSizePx,
  subtitleFontSizeVar,
  subtitleStyleAttributes,
} from "./subtitle-style";

const globalsCss = readFileSync(
  new URL("../../../../../packages/ui/src/styles/globals.css", import.meta.url),
  "utf8",
);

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

describe("subtitleFontSizePx and shared CSS variables", () => {
  it("stays in sync with globals.css custom properties and video::cue rules", () => {
    const sizes = ["small", "medium", "large"] as const;

    expect(Object.keys(SUBTITLE_FONT_SCALES).toSorted()).toStrictEqual([...sizes].toSorted());

    for (const size of sizes) {
      const cssVar = subtitleFontSizeVar(size);
      const cssValue = subtitleFontSizeCss(size);

      expect(globalsCss).toContain(`${cssVar}: ${cssValue};`);
      expect(globalsCss).toMatch(
        new RegExp(
          `video\\[data-subtitle-size="${size}"\\]::cue\\s*\\{\\s*font-size:\\s*var\\(${cssVar}\\);`,
          "u",
        ),
      );
    }
  });

  it("computes the clamped pixel font size for small, medium, and large", () => {
    // At 1280x720 with 16px root font size, all three sit in their fluid vh range.
    expect(subtitleFontSizePx("small", 720, 16)).toBeCloseTo(15.84, 5);
    expect(subtitleFontSizePx("medium", 720, 16)).toBeCloseTo(21.6, 5);
    expect(subtitleFontSizePx("large", 720, 16)).toBeCloseTo(28.8, 5);

    // Clamps to minRem on short viewports and maxRem on tall viewports.
    expect(subtitleFontSizePx("small", 360, 16)).toBe(14);
    expect(subtitleFontSizePx("medium", 360, 16)).toBe(18);
    expect(subtitleFontSizePx("large", 360, 16)).toBe(24);

    expect(subtitleFontSizePx("small", 2160, 16)).toBe(24);
    expect(subtitleFontSizePx("medium", 2160, 16)).toBe(32);
    expect(subtitleFontSizePx("large", 2160, 16)).toBe(44);

    // Follows custom root font sizes and guards non-positive dimensions.
    expect(subtitleFontSizePx("medium", 360, 20)).toBe(22.5);
    expect(subtitleFontSizePx("medium", 0, 16)).toBe(0);
    expect(subtitleFontSizePx("medium", 720, 0)).toBe(0);
  });
});
