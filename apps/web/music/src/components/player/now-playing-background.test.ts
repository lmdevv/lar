import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { placeholderColors } from "../../lib/art";

import { nowPlayingBackground } from "./now-playing-background";

describe("nowPlayingBackground", () => {
  it("adds no colors or sizes of its own beyond the cover tints and the background token", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1 }), (seed) => {
        const colors = placeholderColors(seed);
        const { backgroundImage } = nowPlayingBackground(colors);
        const [light, deep] = colors;

        const rest = (backgroundImage ?? "")
          .replace(`oklch(from ${light} min(l, 0.46) c h)`, "")
          .replace(`oklch(from ${deep} min(l, 0.27) c h)`, "");

        expect(rest).toContain("var(--color-dark-bg) 100%");
        expect(rest).not.toMatch(/#|rgb|oklab\(|oklch|px|rem/);
      }),
    );
  });
});
