import { rgbaToThumbHash } from "thumbhash";
import { describe, expect, it } from "vitest";

import { blurImage } from "./blur";

describe("a tile's blur", () => {
  it("draws a ThumbHash and nothing else", () => {
    const pixels = new Uint8Array(4 * 4 * 4).fill(200);
    const hash = btoa(String.fromCharCode(...rgbaToThumbHash(4, 4, pixels)));

    expect(blurImage(hash)).toMatch(/^data:image\/png;base64,/u);
    expect(blurImage("not base64!")).toBeNull();
    expect(blurImage("")).toBeNull();
  });
});
