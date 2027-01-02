import type { PictureFile } from "@lar-media/photos-core/tile";
import { describe, expect, it } from "vitest";

import { pictureSource } from "./picture-source";

const file: PictureFile = { photoId: "p1", version: "v1", rendition: "thumb", seal: "s" };

const open = (pass: string | null) => ({
  addressOf: ({ photoId }: PictureFile) =>
    pass === null ? null : `https://lar/${photoId}?${pass}`,
  isOpen: true,
});

const keyOf = (of: PictureFile) => pictureSource(open("pass"), of)?.cacheKey;

describe("what a picture loads from", () => {
  it("is nothing while the pictures on the phone may be another one's", () => {
    expect(pictureSource({ ...open("pass"), isOpen: false }, file)).toBeNull();
    expect(pictureSource({ ...open(null), isOpen: false }, file)).toBeNull();
  });

  it("is kept by the same name under every pass, and before there is one", () => {
    const names = ["one pass", "the next", null].map(
      (pass) => pictureSource(open(pass), file)?.cacheKey,
    );

    expect(new Set(names)).toEqual(new Set([keyOf(file)]));
  });

  it("is the server under a pass, and only the phone without one", () => {
    expect(pictureSource(open("pass"), file)?.uri).toBe("https://lar/p1?pass");
    expect(pictureSource(open(null), file)?.uri).toMatch(/^photo:/u);
  });

  it("is another picture for another photo, version, or rendition", () => {
    const others: ReadonlyArray<PictureFile> = [
      { ...file, photoId: "p2" },
      { ...file, version: "v2" },
      { ...file, rendition: "preview" },
    ];

    expect(new Set([file, ...others].map(keyOf)).size).toBe(4);
  });
});
