import { Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PhotoId } from "@/library/photo-id";

import { Details, cameraName, offsetText, settingsOf, sizeText } from "./details";
import type { PhotoDetail } from "./details";

const VaultId = Schema.String.pipe(Schema.brand("Id<photoVaults>"));

const DETAIL: Omit<PhotoDetail, "camera" | "place"> = {
  id: PhotoId.make("p1"),
  version: null,
  takenAt: 5,
  tie: "a",
  inVault: true,
  kind: "image",
  width: 4032,
  height: 3024,
  durationMs: null,
  blur: null,
  favorite: false,
  state: "ready",
  seals: { thumb: null, preview: null, play: null, original: null },
  seenIn: "place",
  shelf: "timeline",
  goesAt: null,
  name: "a.jpg",
  bytes: 1000,
  takenOffset: 120,
  takenFrom: "exif",
  position: null,
};

/** A size as the language the tests run in writes it. */
const inUnit = (value: number, unit: string): string =>
  new Intl.NumberFormat(undefined, {
    style: "unit",
    unit,
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(value);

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

  it("names the camera, its lens, and how it was set", () => {
    const camera = {
      make: "Lar",
      model: "One",
      lens: "Wide",
      aperture: 1.8,
      exposureSeconds: 0.01,
      iso: 100,
      focalLengthMm: 5.7,
    };

    const html = renderToStaticMarkup(
      <Details detail={{ ...DETAIL, camera, place: { kind: "vault", id: VaultId.make("v1") } }} />,
    );

    expect(html).toMatch(
      /<p>Lar One<\/p><p[^>]*>Wide<\/p><p[^>]*>f\/1.8 · 1\/100 s · ISO 100 · 5.7 mm<\/p>/u,
    );
  });

  it("writes a file's size in the unit that fits", () => {
    expect(sizeText(0)).toBe(inUnit(0, "byte"));
    expect(sizeText(4_230_000)).toBe(inUnit(4.2, "megabyte"));
    expect(sizeText(7e12)).toBe(inUnit(7000, "gigabyte"));
  });
});
