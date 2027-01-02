import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { AlbumId } from "./album";
import { cameraName, offsetText, openFiles, photoFacts, photoIn, settingsOf } from "./details";
import type { OwnDetail, PhotoDetail } from "./details";
import { PhotoId } from "./photo-id";

describe("what a photo is asked for with", () => {
  it("names the album it is opened from, and none outside one", () => {
    expect(photoIn("sea", null)).toStrictEqual({ photoId: "sea" });
    expect(photoIn("sea", { id: AlbumId.make("trip") })).toStrictEqual({
      photoId: "sea",
      albumId: "trip",
    });
  });
});

describe("a photo's details in words", () => {
  it("writes how far from UTC a photo was taken", () => {
    expect(offsetText(330)).toBe("UTC+05:30");
    expect(offsetText(-210)).toBe("UTC-03:30");
    expect(offsetText(0)).toBe("UTC+00:00");
  });

  it("names a camera once, though its model names the maker too", () => {
    expect(cameraName({ make: "Canon", model: "Canon EOS R5" })).toBe("Canon EOS R5");
    expect(cameraName({ make: "Lar", model: "One" })).toBe("Lar One");
    expect(cameraName({ make: null, model: "One" })).toBe("One");
    expect(cameraName({ make: null, model: null })).toBeNull();
  });

  it("writes how the camera was set, as far as it is known", () => {
    expect(settingsOf({ aperture: 2, exposureSeconds: 0.004, iso: 100, focalLengthMm: 35 })).toBe(
      "f/2 · 1/250 s · ISO 100 · 35 mm",
    );
    expect(settingsOf({ aperture: null, exposureSeconds: 2, iso: 800, focalLengthMm: null })).toBe(
      "2 s · ISO 800",
    );
    expect(
      settingsOf({ aperture: null, exposureSeconds: null, iso: null, focalLengthMm: null }),
    ).toBe("");
  });
});

const LibraryId = Schema.String.pipe(Schema.brand("Id<libraries>"));

describe("what a client opens a photo with", () => {
  const detail = {
    id: PhotoId.make("sea"),
    version: "v1",
    inVault: false,
    takenAt: Date.UTC(2024, 6, 3),
    tie: "a",
    kind: "image",
    width: 4032,
    height: 3024,
    durationMs: null,
    live: false,
    clip: null,
    blur: null,
    state: "ready",
    seals: { thumb: "t", preview: "p", play: null, original: null },
    favorite: false,
    seenIn: "album",
    addedBy: null,
  } as const satisfies PhotoDetail;

  const album = AlbumId.make("trip");

  it("plays a video's own file until its copy is there, then the copy", () => {
    const { addedBy: _, ...shared } = detail;

    const own: OwnDetail = {
      ...shared,
      seals: { ...detail.seals, original: "own" },
      seenIn: "place",
      inAlbum: false,
      shelf: "timeline",
      goesAt: null,
      name: "sea.mov",
      bytes: 1,
      takenOffset: null,
      takenFrom: "exif",
      camera: null,
      position: null,
      place: { kind: "library", id: LibraryId.make("l"), name: "Trips" },
    };

    const copied = { ...own, seals: { ...own.seals, play: "copy" } };

    expect(openFiles(own, null).film?.rendition).toBe("original");
    expect(openFiles(copied, null).film?.rendition).toBe("play");
    expect(openFiles(copied, null).original?.rendition).toBe("original");
    expect(openFiles(detail, null).film).toBeNull();
  });

  it("asks for the clip of a lent Live Photo by its own name, and by way of the album", () => {
    const clip = {
      id: PhotoId.make("sea-clip"),
      version: "v2",
      durationMs: 2900,
      seals: { play: "copy", original: null },
    };

    expect(openFiles({ ...detail, live: true, clip }, album)).toEqual({
      original: null,
      film: null,
      clip: {
        photoId: "sea-clip",
        version: "v2",
        rendition: "play",
        seal: "copy",
        albumId: "trip",
      },
      clipOriginal: null,
    });
  });

  it("tells of a lent photo only what its album does, and leaves out what is not known", () => {
    expect(photoFacts(detail).map(({ name }) => name)).toEqual(["Taken", "Size"]);
    expect(photoFacts({ ...detail, width: null }).map(({ name }) => name)).toEqual(["Taken"]);
  });
});
