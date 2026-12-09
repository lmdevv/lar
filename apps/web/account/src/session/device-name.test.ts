import { describe, expect, it } from "vitest";

import { deviceName } from "./device-name";

describe("deviceName", () => {
  it("names a browser and its system", () => {
    expect(
      deviceName(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome on Linux");
    expect(
      deviceName(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      ),
    ).toBe("Safari on Mac");
  });

  it("names a desktop app by its own name, not Chrome's", () => {
    expect(
      deviceName(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) LarMovies/0.13.0 Chrome/156.0.8078.80 Electron/45.6.1 Safari/537.36",
      ),
    ).toBe("Lar Movies on Mac");
    expect(
      deviceName(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) LarMusic/0.13.0 Chrome/156.0.8078.80 Electron/45.6.1 Safari/537.36",
      ),
    ).toBe("Lar Music on Windows");
    expect(
      deviceName(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) LarMovies/0.13.0 Chrome/156.0.8078.80 Electron/45.2.3 Safari/537.36",
      ),
    ).toBe("Lar Movies on Linux");
  });
});
