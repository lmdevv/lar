import { describe, expect, it } from "vitest";

import { AlbumId } from "./album";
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
  live: false,
  blur: null,
  favorite: true,
  state: "processing",
  seals: { thumb: "t", preview: null },
};

describe("the tile of a listed photo", () => {
  it("says whether the photo is in the person's vault", () => {
    expect(tileOf(ROW, null).inVault).toBe(true);
    expect(tileOf({ ...ROW, inVault: false }, null).inVault).toBe(false);
  });

  it("says whether only an album shows it, by the album's list or by its own details", () => {
    expect(tileOf({ ...ROW }, null).lent).toBe(false);
    expect(tileOf({ ...ROW, inVault: false, lent: true }, null).lent).toBe(true);
    expect(tileOf({ ...ROW, inVault: false, seenIn: "album" }, null).lent).toBe(true);
    expect(tileOf({ ...ROW, inVault: false, seenIn: "place" }, null).lent).toBe(false);
  });

  it("says whether it is a Live Photo", () => {
    expect(tileOf(ROW, null).live).toBe(false);
    expect(tileOf({ ...ROW, kind: "image", live: true }, null).live).toBe(true);
  });

  it("has no size and no picture the server has none of yet", () => {
    expect(tileOf(ROW, null)).toMatchObject({
      kind: "video",
      width: 0,
      height: 0,
      thumb: { photoId: "p1", rendition: "thumb", seal: "t" },
      preview: null,
    });
  });

  it("asks for the pictures of an album's photo in the album's name, but for one's own", () => {
    const album = AlbumId.make("trip");

    expect(tileOf({ ...ROW, inVault: false }, album).thumb?.albumId).toBe(album);
    expect(tileOf({ ...ROW }, album).thumb?.albumId).toBeUndefined();
    expect(tileOf({ ...ROW, inVault: false }, null).thumb?.albumId).toBeUndefined();
  });

  it("is the same one for the same row", () => {
    expect(tileOf(ROW, null)).toBe(tileOf(ROW, null));
    expect(tileOf({ ...ROW }, null)).not.toBe(tileOf(ROW, null));
  });

  it("stays the one it was when the server sends the same row again", () => {
    const last = tileOf(ROW, null);

    expect(tileOf({ ...ROW, seals: { ...ROW.seals } }, null, last)).toBe(last);
    expect(tileOf({ ...ROW, favorite: false }, null, last).favorite).toBe(false);
    expect(
      tileOf({ ...ROW, seals: { ...ROW.seals, preview: "p" } }, null, last).preview?.seal,
    ).toBe("p");
  });
});
