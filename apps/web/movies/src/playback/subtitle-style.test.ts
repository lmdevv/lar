import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DEFAULT_SUBTITLE_STYLE, subtitleStyleAttributes } from "./subtitle-style";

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

describe("shared subtitle CSS rules", () => {
  it("declares matching size, color, and backdrop rules for the HTML overlay and native video::cue fallback", () => {
    for (const size of ["small", "medium", "large"] as const) {
      expect(globalsCss).toContain(`--subtitle-font-size-${size}:`);
      expect(globalsCss).toContain(
        `[data-slot="subtitle-overlay"][data-subtitle-size="${size}"] [data-slot="subtitle-cue"]`,
      );
      expect(globalsCss).toContain(`video[data-subtitle-size="${size}"]::cue`);
    }

    for (const color of ["white", "yellow"] as const) {
      expect(globalsCss).toContain(
        `[data-slot="subtitle-overlay"][data-subtitle-color="${color}"] [data-slot="subtitle-cue"]`,
      );
      expect(globalsCss).toContain(`video[data-subtitle-color="${color}"]::cue`);
    }

    for (const backdrop of ["none", "shadow", "box"] as const) {
      expect(globalsCss).toContain(
        `[data-slot="subtitle-overlay"][data-subtitle-backdrop="${backdrop}"] [data-slot="subtitle-cue"]`,
      );
      expect(globalsCss).toContain(`video[data-subtitle-backdrop="${backdrop}"]::cue`);
    }
  });
});
