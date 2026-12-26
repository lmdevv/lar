import { describe, expect, it } from "vitest";

import { moviesTables } from "../convex/movies/schema";
import { MOVIES_TABLE_NAMES } from "../convex/movies/tables";
import { musicTables } from "../convex/music/schema";
import { MUSIC_TABLE_NAMES } from "../convex/music/tables";
import { photosTables } from "../convex/photos/schema";
import { PHOTOS_TABLE_NAMES } from "../convex/photos/tables";

describe("single-writer table lists", () => {
  it("match every table declared in moviesTables", () => {
    expect([...MOVIES_TABLE_NAMES].toSorted()).toEqual(Object.keys(moviesTables).toSorted());
  });

  it("match every table declared in musicTables", () => {
    expect([...MUSIC_TABLE_NAMES].toSorted()).toEqual(Object.keys(musicTables).toSorted());
  });

  it("match every table declared in photosTables", () => {
    expect([...PHOTOS_TABLE_NAMES].toSorted()).toEqual(Object.keys(photosTables).toSorted());
  });
});
