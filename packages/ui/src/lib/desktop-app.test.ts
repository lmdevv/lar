import { describe, expect, it } from "vitest";

import { desktopAppIn } from "./desktop-app";

/** Electron's user agents for the desktop apps, as each app reports it on its system. */
const MOVIES_ON_LINUX =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) LarMovies/0.13.0 Chrome/156.0.8078.80 Electron/45.2.3 Safari/537.36";

const MOVIES_ON_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) LarMovies/0.13.0 Chrome/156.0.8078.80 Electron/45.6.1 Safari/537.36";

const MUSIC_ON_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) LarMusic/0.13.0 Chrome/156.0.8078.80 Electron/45.6.1 Safari/537.36";

const BROWSERS = [
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Slack/4.41.0 Chrome/131.0.0.0 Electron/33.0.0 Safari/537.36",
];

describe("desktopAppIn", () => {
  it("reads the desktop app from its user agent on every system", () => {
    expect([MOVIES_ON_LINUX, MOVIES_ON_MAC, MUSIC_ON_WINDOWS].map(desktopAppIn)).toStrictEqual([
      "movies",
      "movies",
      "music",
    ]);
  });

  it("reads browsers and other Electron apps as no desktop app", () => {
    expect(BROWSERS.map(desktopAppIn)).toStrictEqual([null, null, null, null, null]);
  });

  it("needs the whole token and a version", () => {
    expect(desktopAppIn(MOVIES_ON_LINUX.replace("LarMovies/", "NotLarMovies/"))).toBeNull();
    expect(desktopAppIn(MOVIES_ON_LINUX.replace("LarMovies/0.13.0", "LarMovies/"))).toBeNull();
  });
});
