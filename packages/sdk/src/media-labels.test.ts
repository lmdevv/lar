import { BitsPerSecond } from "@lar-media/contracts/units";
import { describe, expect, it } from "vitest";

import { autoQualityLabel, pictureLabel } from "./media-labels";

describe("pictureLabel", () => {
  it("names a picture by its class, a wide one by its width, and a small one by its lines", () => {
    expect(pictureLabel(3840, 2160)).toBe("4K");
    expect(pictureLabel(2560, 1440)).toBe("1440p");
    expect(pictureLabel(1920, 1080)).toBe("1080p");
    expect(pictureLabel(1920, 804)).toBe("1080p");
    expect(pictureLabel(1280, 720)).toBe("720p");
    expect(pictureLabel(854, 480)).toBe("480p");
    expect(pictureLabel(640, 360)).toBe("360p");
  });
});

describe("autoQualityLabel", () => {
  const video = { codec: "hevc", width: 1920, height: 1080, dynamicRange: "sdr" } as const;

  it("names the picture Auto sends once the service fitted the stream under a limit", () => {
    expect(autoQualityLabel({ video, connection: { limit: BitsPerSecond.make(7_800_000) } })).toBe(
      "Auto · 1080p",
    );
  });

  it("says Auto alone while nothing is learned, off Auto, and before a stream", () => {
    expect(autoQualityLabel({ video, connection: {} })).toBe("Auto");
    expect(autoQualityLabel({ video })).toBe("Auto");
    expect(autoQualityLabel(null)).toBe("Auto");
  });
});
