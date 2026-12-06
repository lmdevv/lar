import { describe, expect, it } from "vitest";

import { testSeconds } from "./test-seconds";

const ESC = "\u001B";

describe("testSeconds", () => {
  it("lists each file of two seconds or more, slowest first, from colored and plain lines", () => {
    const output = [
      `unit tests\tRun tests\t2026-12-06T02:41:55Z  ^[[32m✓^[[39m ^[[30m^[[43m other ^[[49m^[[39m packages/player/src/lyrics.test.ts ^[[2m(^[[22m^[[2m13 tests^[[22m^[[2m)^[[22m^[[32m 2600^[[2mms^[[22m^[[39m`,
      `2026-12-05T22:25:48Z  ${ESC}[32m✓${ESC}[39m ${ESC}[30m${ESC}[43m other ${ESC}[49m${ESC}[39m packages/platform/test/music/lyrics.test.ts ${ESC}[2m(${ESC}[22m${ESC}[2m16 tests${ESC}[22m${ESC}[2m)${ESC}[22m${ESC}[33m 37910${ESC}[2mms${ESC}[22m${ESC}[39m`,
      " ❯ apps/media/src/playback/hls.test.ts (4 tests | 1 failed) 5400ms",
      " ✓ apps/web/music/src/queue.test.tsx (9 tests) 1499ms",
      "   ✓ music lyrics lookups (16)",
    ].join("\n");

    expect(Object.entries(testSeconds(output))).toEqual([
      ["packages/platform/test/music/lyrics.test.ts", 38],
      ["apps/media/src/playback/hls.test.ts", 5],
      ["packages/player/src/lyrics.test.ts", 3],
    ]);
  });

  it("keeps the longer time of a file two jobs ran", () => {
    const output = [
      " ✓  other  packages/platform/test/core/people.test.ts (12 tests | 12 skipped) 3ms",
      " ✓  other  packages/platform/test/core/people.test.ts (12 tests) 41250ms",
      " ✓  other  packages/platform/test/core/people.test.ts (12 tests) 2100ms",
    ].join("\n");

    expect(testSeconds(output)).toEqual({ "packages/platform/test/core/people.test.ts": 41 });
  });
});
