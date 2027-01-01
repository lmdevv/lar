import type { PictureFile } from "@lar-media/photos-core/tile";
import { expect, it } from "vitest";

import { playsFrom, playsOn } from "./plays";
import type { Plays } from "./plays";

const file: PictureFile = { photoId: "p1", version: "v1", rendition: "play", seal: "one" };

const plays: Plays = { id: "p1", kind: "film", file: null };

const on = { ...plays, file };

it("plays on from the file it has while the server says nothing of it", () => {
  expect(playsFrom(plays, null)).toBe(plays);
  expect(playsFrom(plays, file)).toEqual(on);
  expect(playsFrom(on, null)).toBe(on);
});

it("goes on from the same file under a new seal, and from another one", () => {
  const other = { ...file, version: "v2" };

  expect(playsFrom(on, { ...file, seal: "two" })).toBe(on);
  expect(playsFrom(on, other)).toEqual({ ...on, file: other });
});

it("ends once its photo is not among the pages that are left", () => {
  expect(playsOn(on, [{ id: "p0" }, { id: "p1" }])).toBe(on);
  expect(playsOn(on, [{ id: "p2" }])).toBeNull();
  expect(playsOn(null, [{ id: "p1" }])).toBeNull();
});
