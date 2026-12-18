import { describe, expect, it } from "vitest";

import type { Id } from "../../convex/_generated/dataModel";
import { visibleDetails } from "../../convex/movies/curation";

// SAFETY: these opaque fixture IDs are only compared or hashed, never passed to a database.
const isId = <T extends "titles" | "collections">(table: T, value: string): value is Id<T> =>
  value.startsWith(`${table}:`);

const id = <T extends "titles" | "collections">(table: T, name: string): Id<T> => {
  const value = `${table}:${name}`;

  if (!isId(table, value)) throw new Error("Invalid fixture ID");

  return value;
};

const cover = id("titles", "cover");

const film = id("titles", "film");

const doc = {
  _id: id("collections", "weekend"),
  updatedAt: 1,
  artworkTitleId: cover,
  poster: "a1.poster",
  backdrop: "a1.backdrop",
};

const editor = { editable: true, memberCount: 2 };

describe("collection visibility", () => {
  it("hides the artwork keys, source and revision when the source is restricted", () => {
    expect(visibleDetails(doc, [film], editor)).toEqual({
      revision: null,
      artworkTitleId: null,
      artwork: { poster: null, backdrop: null },
    });
  });

  it("only gives a revision to a complete editor and binds it to order and changes", () => {
    const ids = [cover, film];
    const shown = visibleDetails(doc, ids, editor);

    expect(shown.artwork.poster).toBe(doc.poster);
    expect(shown.revision).toBeTruthy();
    expect(visibleDetails(doc, ids, { ...editor, editable: false }).revision).toBeNull();
    expect(visibleDetails(doc, [film, cover], editor).revision).not.toBe(shown.revision);
    expect(visibleDetails({ ...doc, updatedAt: 2 }, ids, editor).revision).not.toBe(shown.revision);
  });
});
