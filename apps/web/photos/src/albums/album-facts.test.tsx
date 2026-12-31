import { AlbumId } from "@lar-media/photos-core/album";
import type { Album } from "@lar-media/photos-core/album";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AlbumFacts } from "./album-facts";
import { lastChangedFirst } from "./use-albums";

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

const wordsOf = (album: Album, shown?: number): string =>
  renderToStaticMarkup(<AlbumFacts album={album} shown={shown ?? null} />).replaceAll(
    /<[^>]+>/gu,
    " ",
  );

describe("what is said of an album", () => {
  it("is who else sees it: nobody, some people, or everyone", () => {
    expect(wordsOf(albumOf())).not.toMatch(/Shared|Everyone/u);
    expect(wordsOf(albumOf({ sharedWithPeople: true }))).toMatch(/Shared/u);
    expect(wordsOf(albumOf({ sharedWithPeople: true }))).not.toMatch(/Everyone/u);
    expect(wordsOf(albumOf({ visibility: "shared" }))).toMatch(/4 photos · Everyone.*Shared/u);
  });

  it("is how many photos the person sees once that is known, and what it holds until then", () => {
    expect(wordsOf(albumOf())).toContain("4 photos");
    expect(wordsOf(albumOf(), 0)).toContain("0 photos");
    expect(wordsOf(albumOf({ access: "viewer", count: null }))).not.toContain("photo");
    expect(wordsOf(albumOf({ access: "viewer", count: null }), 1)).toContain("1 photo");
  });
});

describe("the albums", () => {
  it("go with the one that changed last first", () => {
    const albums = [3, 9, 1].map((updatedAt) => albumOf({ updatedAt }));

    expect(lastChangedFirst(albums).map(({ updatedAt }) => updatedAt)).toEqual([9, 3, 1]);
  });
});
