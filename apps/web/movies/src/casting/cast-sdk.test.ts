import { describe, expect, it } from "vitest";

import { castCapableBrowser } from "./cast-sdk";

const CHROME =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** User agents that cast with the SDK: Chrome and Edge. */
const CASTING = [CHROME, `${CHROME} Edg/141.0.0.0`];

/** User agents that do not: Safari, Firefox, and the Lar Movies app on each system. */
const NOT_CASTING = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) LarMovies/0.13.0 Chrome/156.0.8078.80 Electron/45.2.3 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) LarMovies/0.13.0 Chrome/156.0.8078.80 Electron/45.6.1 Safari/537.36",
];

describe("castCapableBrowser", () => {
  it("loads the Cast SDK in Chromium browsers and never in the desktop app", () => {
    expect(CASTING.map(castCapableBrowser)).toStrictEqual([true, true]);
    expect(NOT_CASTING.map(castCapableBrowser)).toStrictEqual([false, false, false, false]);
  });
});
