import { describe, expect, it } from "vitest";

import { showsPageOf } from "./page-route";

const stack = (...routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>) => ({
  index: routes.length - 1,
  routes,
});

describe("showsPageOf", () => {
  it("knows a record's page on top of the stack, by kind and id", () => {
    const search = { name: "index" };

    expect(
      showsPageOf(stack(search, { name: "album/[id]", params: { id: "a1" } }), "album", "a1"),
    ).toBe(true);
    expect(
      showsPageOf(
        stack(search, { name: "artist/[id]/index", params: { id: "r1" } }),
        "artist",
        "r1",
      ),
    ).toBe(true);
  });

  it("refuses another record, another kind, and a screen the page sits under", () => {
    const album = { name: "album/[id]", params: { id: "a1" } };

    expect(showsPageOf(stack(album), "album", "a2")).toBe(false);
    expect(showsPageOf(stack(album), "artist", "a1")).toBe(false);
    expect(
      showsPageOf(stack(album, { name: "artist/[id]/index", params: { id: "r1" } }), "album", "a1"),
    ).toBe(false);
    expect(showsPageOf(stack({ name: "albums" }), "album", "a1")).toBe(false);
    expect(showsPageOf(undefined, "album", "a1")).toBe(false);
  });
});
