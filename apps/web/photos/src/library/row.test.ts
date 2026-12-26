import { describe, expect, it } from "vitest";

import { PhotoId } from "./photo-id";
import { tileOf } from "./row";
import type { PhotoRow } from "./row";

const ROW: PhotoRow = {
  id: PhotoId.make("p1"),
  version: null,
  takenAt: 5,
  tie: "a",
  inVault: true,
  kind: "video",
  width: null,
  height: null,
  durationMs: 900,
  blur: null,
  favorite: true,
  state: "processing",
  seals: { thumb: "t", preview: null },
};

describe("the tile of a listed photo", () => {
  it("says whether the photo is in the person's vault", () => {
    expect(tileOf(ROW).inVault).toBe(true);
    expect(tileOf({ ...ROW, inVault: false }).inVault).toBe(false);
  });

  it("has no size and no picture the server has none of yet", () => {
    expect(tileOf(ROW)).toMatchObject({
      kind: "video",
      width: 0,
      height: 0,
      thumb: { photoId: "p1", rendition: "thumb", seal: "t" },
      preview: null,
    });
  });

  it("is the same one for the same row", () => {
    expect(tileOf(ROW)).toBe(tileOf(ROW));
    expect(tileOf({ ...ROW })).not.toBe(tileOf(ROW));
  });

  it("stays the one it was when the server sends the same row again", () => {
    const last = tileOf(ROW);

    expect(tileOf({ ...ROW, seals: { ...ROW.seals } }, last)).toBe(last);
    expect(tileOf({ ...ROW, favorite: false }, last).favorite).toBe(false);
    expect(tileOf({ ...ROW, seals: { ...ROW.seals, preview: "p" } }, last).preview?.seal).toBe("p");
  });
});
