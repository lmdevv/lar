import { Option } from "effect";
import { assert, boolean, constant, integer, option, property, record, webUrl } from "fast-check";
import type { Arbitrary } from "fast-check";
import { describe, expect, it } from "vitest";

import { parseServerOrigin } from "./server-address";
import { DEFAULT_SETTINGS, formatSettings, parseSettings } from "./settings";
import type { Settings } from "./settings";

const server = Option.getOrThrow(parseServerOrigin("https://nas.tailnet.ts.net"));

const saved: Settings = {
  server,
  window: { bounds: { x: 40, y: 60, width: 1280, height: 800 }, maximized: true },
};

const settingsArbitrary: Arbitrary<Settings> = record({
  server: option(
    webUrl({ validSchemes: ["http", "https"] }).chain((url) =>
      constant(Option.getOrNull(parseServerOrigin(new URL(url).origin))),
    ),
    { nil: null },
  ),
  window: option(
    record({
      bounds: record({
        x: integer({ min: -10_000, max: 10_000 }),
        y: integer({ min: -10_000, max: 10_000 }),
        width: integer({ min: 1, max: 10_000 }),
        height: integer({ min: 1, max: 10_000 }),
      }),
      maximized: boolean(),
    }),
    { nil: null },
  ),
});

describe("settings", () => {
  it("reads back every settings it writes", () => {
    expect(parseSettings(formatSettings(saved))).toStrictEqual(saved);

    assert(
      property(settingsArbitrary, (settings) => {
        expect(parseSettings(formatSettings(settings))).toEqual(settings);
      }),
      { numRuns: 200 },
    );
  });

  it("reads a damaged file as the defaults and a damaged field as null", () => {
    for (const text of ["", "{", "null", "[]", '"https://nas.tailnet.ts.net"']) {
      expect(parseSettings(text)).toStrictEqual(DEFAULT_SETTINGS);
    }

    expect(
      parseSettings(
        JSON.stringify({ server: "https://nas.tailnet.ts.net", window: { bounds: 1 } }),
      ),
    ).toStrictEqual({ server, window: null });
    expect(
      parseSettings(
        JSON.stringify({ server: "https://nas.tailnet.ts.net/movies/", window: saved.window }),
      ),
    ).toStrictEqual({ server: null, window: saved.window });
    expect(
      parseSettings(
        JSON.stringify({
          server: "https://nas.tailnet.ts.net",
          window: { bounds: { x: 0, y: 0, width: 0, height: 800 }, maximized: false },
        }),
      ),
    ).toStrictEqual({ server, window: null });
  });
});
