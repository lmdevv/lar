import { describe, expect, it } from "vitest";

import { AlbumId, factsOf, isShared, mayFill } from "./album";
import type { Album } from "./album";

const albumOf = (over: Partial<Album> = {}): Album => ({
  id: AlbumId.make("trip"),
  name: "Trip",
  owner: null,
  access: "owner",
  visibility: "private",
  sharedWithPeople: false,
  count: 4,
  cover: null,
  updatedAt: 0,
  ...over,
});

describe("an album", () => {
  it("is told of by how many photos the person sees, and by what it holds until that is known", () => {
    expect(factsOf(albumOf())).toBe("4 photos");
    expect(factsOf(albumOf(), 0)).toBe("0 photos");
    expect(factsOf(albumOf({ access: "viewer", count: null }))).toBe("");
    expect(factsOf(albumOf({ access: "viewer", count: null }), 1)).toBe("1 photo");
    expect(factsOf(albumOf({ visibility: "shared" }))).toBe("4 photos · Everyone");
  });

  it("is shared once anyone but its owner sees it", () => {
    expect(isShared(albumOf())).toBe(false);
    expect(isShared(albumOf({ sharedWithPeople: true }))).toBe(true);
    expect(isShared(albumOf({ visibility: "shared" }))).toBe(true);
    expect(isShared(albumOf({ access: "viewer" }))).toBe(true);
  });

  it("takes photos from all but those who may only look", () => {
    expect(mayFill(albumOf())).toBe(true);
    expect(mayFill(albumOf({ access: "viewer" }))).toBe(false);
  });
});
