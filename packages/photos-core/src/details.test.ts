import { describe, expect, it } from "vitest";

import { AlbumId } from "./album";
import { cameraName, offsetText, photoIn, settingsOf } from "./details";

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
