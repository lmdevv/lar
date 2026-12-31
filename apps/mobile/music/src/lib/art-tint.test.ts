import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { artKey, bandTint, blurhashAverage, parseHex, playerTint, stationColors } from "./art-tint";
import type { Rgb } from "./art-tint";

const PLAYER_LIGHT = parseHex("#f3ece3");

const PLAYER_DARK = parseHex("#211b16");

if (PLAYER_LIGHT === null || PLAYER_DARK === null) throw new Error("the player tokens must parse");

const BLUE_LINES: Rgb = { r: 190, g: 130, b: 100 };

const distance = (a: string, b: Rgb): number => {
  const color = parseHex(a);

  if (color === null) throw new Error(`${a} must be a hex color`);

  return Math.max(Math.abs(color.r - b.r), Math.abs(color.g - b.g), Math.abs(color.b - b.b));
};

const spread = (color: string): number => {
  const parsed = parseHex(color);

  if (parsed === null) throw new Error(`${color} must be a hex color`);

  return Math.max(parsed.r, parsed.g, parsed.b) - Math.min(parsed.r, parsed.g, parsed.b);
};

describe("blurhashAverage", () => {
  it("reads the mean color from a BlurHash", () => {
    expect(blurhashAverage("LEHV6nWB2yk8pyo0adR*.7kCMdnj")).toEqual({ r: 151, g: 150, b: 149 });
    expect(blurhashAverage("00Rh?C")).not.toBeNull();
  });

  it("has no color for something that is not a BlurHash", () => {
    expect(blurhashAverage("")).toBeNull();
    expect(blurhashAverage("LEH")).toBeNull();
    expect(blurhashAverage("LE  6nWB")).toBeNull();
  });
});

describe("playerTint", () => {
  it("reproduces the player tokens for Blue Lines in both themes", () => {
    expect(distance(playerTint(BLUE_LINES, PLAYER_LIGHT), PLAYER_LIGHT)).toBeLessThanOrEqual(4);
    expect(distance(playerTint(BLUE_LINES, PLAYER_DARK), PLAYER_DARK)).toBeLessThanOrEqual(4);
  });

  it("stays neutral for a grey cover", () => {
    expect(spread(playerTint({ r: 128, g: 128, b: 128 }, PLAYER_LIGHT))).toBeLessThanOrEqual(1);
  });

  it("keeps the theme's lightness, so a vivid cover never overpowers the text", () => {
    const vivid = playerTint({ r: 0, g: 40, b: 255 }, PLAYER_LIGHT);
    const parsed = parseHex(vivid);

    expect(parsed).not.toBeNull();
    expect(Math.min(parsed?.r ?? 0, parsed?.g ?? 0, parsed?.b ?? 0)).toBeGreaterThan(200);
    expect(spread(playerTint({ r: 0, g: 40, b: 255 }, PLAYER_DARK))).toBeLessThan(20);
  });
});

describe("artKey", () => {
  it("drops the signature, so a re-signed URL hits the cache", () => {
    expect(artKey("http://h/media/art/abc?exp=1&sig=x")).toBe(
      artKey("http://h/media/art/abc?exp=2&sig=y"),
    );
  });
});

describe("parseHex", () => {
  it("reads six and eight digit colors, ignoring alpha", () => {
    expect(parseHex("#ffffffe8")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseHex("rgb(0 0 0)")).toBeNull();
  });
});

it("distinguishes stations without covers even when their names share a prefix", () => {
  const dawn = stationColors("Aurora FM");
  const dusk = stationColors("Aurora FM Jazz");
  expect(dawn).not.toEqual(dusk);

  for (const [light, dark] of [dawn, dusk, stationColors("ラジオ 📻")]) {
    expect(parseHex(light)).not.toBeNull();
    expect(parseHex(dark)).not.toBeNull();
    expect(light).not.toBe(dark);
  }
});

const linearChannel = (channel: number): number => {
  const value = channel / 255;

  return value <= 0.040_45 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

const relativeLuminance = ({ r, g, b }: Rgb): number =>
  0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);

const whiteContrast = (color: Rgb): number => 1.05 / (relativeLuminance(color) + 0.05);

describe("bandTint", () => {
  it("keeps white text at 4.5:1 or more over any color", async () => {
    const channel = fc.oneof(fc.constantFrom(0, 255), fc.integer({ min: 0, max: 255 }));

    await fc.assert(
      fc.property(fc.record({ r: channel, g: channel, b: channel }), (art) => {
        const band = parseHex(bandTint(art));

        expect(band).not.toBeNull();

        if (band !== null) expect(whiteContrast(band)).toBeGreaterThanOrEqual(4.5);
      }),
      { numRuns: 1000 },
    );
  });

  it("lifts a near-black photo to a grey the page's text stays apart from", () => {
    expect(distance(bandTint({ r: 4, g: 4, b: 4 }), { r: 59, g: 59, b: 59 })).toBeLessThanOrEqual(
      2,
    );
  });
});
