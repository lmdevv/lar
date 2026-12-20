import { BitsPerSecond } from "@lar-media/contracts/units";
import { AutoStart } from "@lar-media/sdk/effect";
import { Option } from "effect";
import { describe, expect, it } from "vitest";

import {
  QUALITY_OPTIONS,
  parseQualityChoice,
  qualityOfSetting,
  qualityOptions,
  qualityRequest,
  qualitySetting,
} from "./quality";

const labels = (options: typeof QUALITY_OPTIONS) => options.map((option) => option.label);

describe("quality choice", () => {
  it("asks on Auto with a report of the stream it replaces, on Original with neither, and at a height with its cap alone", () => {
    expect(qualityRequest("auto", "first")).toStrictEqual({
      quality: Option.none(),
      connection: Option.some({ stalled: false }),
    });
    expect(qualityRequest("auto", "stalled")).toStrictEqual({
      quality: Option.none(),
      connection: Option.some({ stalled: true }),
    });
    expect(qualityRequest("auto", "other")).toStrictEqual({
      quality: Option.none(),
      connection: Option.some({ stalled: false }),
    });

    for (const replacing of ["first", "stalled", "other"] as const) {
      expect(qualityRequest("original", replacing)).toStrictEqual({
        quality: Option.none(),
        connection: Option.none(),
      });
      expect(qualityRequest("1080p", replacing)).toStrictEqual({
        quality: Option.some({ maxHeight: 1080, maxBitrate: 10_000_000 }),
        connection: Option.none(),
      });
    }
  });

  it("applies a startup ceiling bitrate cap on Auto only, and ignores it for manual choices", () => {
    const capped = AutoStart.StartupCeiling.Capped({
      maxBitrate: AutoStart.DEFAULT_GUEST_STARTUP_BITRATE,
    });

    const uncapped = AutoStart.StartupCeiling.Uncapped();

    expect(qualityRequest("auto", "first", capped)).toStrictEqual({
      quality: Option.some({ maxBitrate: 4_000_000 }),
      connection: Option.some({ stalled: false }),
    });
    expect(qualityRequest("auto", "stalled", capped)).toStrictEqual({
      quality: Option.some({ maxBitrate: 4_000_000 }),
      connection: Option.some({ stalled: true }),
    });
    expect(qualityRequest("auto", "first", uncapped)).toStrictEqual({
      quality: Option.none(),
      connection: Option.some({ stalled: false }),
    });
    expect(qualityRequest("original", "first", capped)).toStrictEqual({
      quality: Option.none(),
      connection: Option.none(),
    });
    expect(qualityRequest("1080p", "first", capped)).toStrictEqual({
      quality: Option.some({ maxHeight: 1080, maxBitrate: 10_000_000 }),
      connection: Option.none(),
    });
  });

  it("names Auto for the picture it sends once the service fitted the stream, and only on Auto", () => {
    const fitted = {
      video: { codec: "hevc", width: 1920, height: 804, dynamicRange: "hdr10" as const },
      connection: { limit: BitsPerSecond.make(7_800_000) },
    };

    const unfitted = { ...fitted, connection: {} };

    expect(labels(qualityOptions("auto", fitted))).toStrictEqual([
      "Auto · 1080p",
      "Original",
      "1080p",
      "720p",
      "480p",
    ]);
    expect(labels(qualityOptions("auto", unfitted))[0]).toBe("Auto");
    expect(labels(qualityOptions("auto", null))[0]).toBe("Auto");
    expect(labels(qualityOptions("720p", fitted))[0]).toBe("Auto");
  });

  it("reads only known choices back", () => {
    expect(parseQualityChoice("480p")).toBe("480p");
    expect(parseQualityChoice("4k")).toBeUndefined();
  });

  it("keeps every choice in the device's stream quality setting and reads it back", () => {
    expect(QUALITY_OPTIONS.map((option) => qualitySetting(option.id))).toStrictEqual([
      "auto",
      "original",
      "high",
      "standard",
      "low",
    ]);
    expect(
      QUALITY_OPTIONS.map((option) => qualityOfSetting(qualitySetting(option.id))),
    ).toStrictEqual(QUALITY_OPTIONS.map((option) => option.id));
  });
});
