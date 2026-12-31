import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chooseEngine,
  chooseGaplessProfile,
  chooseStreamProfile,
  codecMimeType,
  qualityOfSetting,
  settingOfQuality,
  streamQualities,
} from "./stream-quality";

const everything = (): boolean => true;

const nothing = (): boolean => false;

const opusInOggOnly = (type: string): boolean => !type.startsWith("audio/webm");

describe("codecMimeType", () => {
  it.each([
    ["FLAC", "audio/flac"],
    ["MPEG 1 Layer 3", "audio/mpeg"],
    ["mp3", "audio/mpeg"],
    ["MPEG-4/AAC", 'audio/mp4; codecs="mp4a.40.2"'],
    ["ALAC", 'audio/mp4; codecs="alac"'],
    ["Opus", 'audio/ogg; codecs="opus"'],
    ["Vorbis I", 'audio/ogg; codecs="vorbis"'],
    ["PCM", "audio/wav"],
  ])("maps %s to %s", (codec, mimeType) => {
    expect(codecMimeType(codec)).toBe(mimeType);
  });

  it("returns null for codecs browsers do not play directly", () => {
    expect(codecMimeType("Windows Media Audio 9")).toBeNull();
    expect(codecMimeType("DSD")).toBeNull();
  });
});

describe("chooseStreamProfile", () => {
  it("plays the original for lossless when the browser can decode it", () => {
    expect(chooseStreamProfile("lossless", "FLAC", everything)).toBe("original");
  });

  it("transcodes lossless to AAC 320 when the browser cannot decode the codec", () => {
    expect(chooseStreamProfile("lossless", "ALAC", (type) => !type.includes("alac"))).toBe(
      "aac-320",
    );
    expect(chooseStreamProfile("lossless", "Windows Media Audio 9", everything)).toBe("aac-320");
  });

  it("plays data saver as Opus only where the browser plays it in WebM", () => {
    expect(chooseStreamProfile("data-saver", "AAC", everything)).toBe("opus-96");
    expect(chooseStreamProfile("data-saver", "Opus", opusInOggOnly)).toBe("aac-128");
  });

  it("high ignores the codec and the browser, and data saver the codec", () => {
    fc.assert(
      fc.property(fc.string(), fc.boolean(), (codec, playable) => {
        const canPlay = playable ? everything : nothing;

        expect(chooseStreamProfile("high", codec, canPlay)).toBe("aac-320");
        expect(chooseStreamProfile("data-saver", codec, canPlay)).toBe(
          playable ? "opus-96" : "aac-128",
        );
      }),
    );
  });
});

describe("qualityOfSetting", () => {
  it("plays music's three qualities from the core's five tiers", () => {
    expect(qualityOfSetting("auto")).toBe("lossless");
    expect(qualityOfSetting("original")).toBe("lossless");
    expect(qualityOfSetting("high")).toBe("high");
    expect(qualityOfSetting("standard")).toBe("high");
    expect(qualityOfSetting("low")).toBe("data-saver");
  });

  it("reads back every quality it saves", () => {
    for (const quality of streamQualities) {
      expect(qualityOfSetting(settingOfQuality(quality))).toBe(quality);
    }
  });
});

const supportArbitrary = fc.record({ flac: fc.boolean(), changeType: fc.boolean() });

describe("chooseEngine", () => {
  it("uses MSE where it is supported, except for data saver and after a failure", () => {
    const support = { flac: true, changeType: true };

    expect(chooseEngine("lossless", support, false)).toBe("mse");
    expect(chooseEngine("high", support, false)).toBe("mse");
    expect(chooseEngine("data-saver", support, false)).toBe("html");
    expect(chooseEngine("lossless", support, true)).toBe("html");
    expect(chooseEngine("lossless", null, false)).toBe("html");
  });
});

describe("chooseGaplessProfile", () => {
  it("streams lossless sources as FLAC at lossless quality and AAC otherwise", () => {
    const support = { flac: true, changeType: true };

    expect(chooseGaplessProfile("lossless", true, support)).toBe("fmp4-flac");
    expect(chooseGaplessProfile("lossless", false, support)).toBe("fmp4-aac");
    expect(chooseGaplessProfile("high", true, support)).toBe("fmp4-aac");
  });

  it("falls back to AAC when the browser has no FLAC in MP4", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...streamQualities),
        fc.boolean(),
        fc.boolean(),
        (quality, lossless, changeType) => {
          expect(chooseGaplessProfile(quality, lossless, { flac: false, changeType })).toBe(
            "fmp4-aac",
          );
        },
      ),
    );
  });

  it("keeps one codec for a whole lossless queue when the browser cannot change codecs", () => {
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 1 }), supportArbitrary, (queue, support) => {
        const profiles = new Set(
          queue.map((lossless) => chooseGaplessProfile("lossless", lossless, support)),
        );

        if (!support.changeType) expect(profiles.size).toBe(1);
      }),
    );
  });
});
