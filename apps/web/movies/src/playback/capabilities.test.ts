import { Struct } from "effect";
import { describe, expect, it } from "vitest";

import type { MediaSupport } from "./capabilities";
import { answeredCapabilities, detectCapabilities, withoutFailedPath } from "./capabilities";

const browser = (options: {
  readonly types: ReadonlyArray<string>;
  readonly maybe?: ReadonlyArray<string>;
  readonly mse: boolean;
  readonly hdr?: boolean;
  /** Types the Media Capabilities API answered for, and its answer; the rest are unknown. */
  readonly efficient?: ReadonlyMap<string, boolean>;
  /** Transfers the Media Capabilities API answered HEVC Main 10 HDR for; the rest are unknown. */
  readonly hdrDecodes?: ReadonlyMap<"pq" | "hlg", boolean>;
}): MediaSupport => ({
  canPlayType: (type) =>
    options.types.includes(type) ? "probably" : (options.maybe ?? []).includes(type) ? "maybe" : "",
  isTypeSupported: options.mse ? (type) => options.types.includes(type) : null,
  hdrDisplay: options.hdr ?? false,
  powerEfficient: (type) => options.efficient?.get(type),
  hdrDecodes: (transfer) => options.hdrDecodes?.get(transfer),
  answered: async () => {},
});

const chrome = browser({
  types: [
    'video/mp4; codecs="avc1.640033"',
    'video/mp4; codecs="av01.0.08M.08"',
    'video/mp4; codecs="av01.0.08M.10"',
    'video/mp4; codecs="vp09.00.40.08"',
    'audio/mp4; codecs="mp4a.40.2"',
    'audio/mp4; codecs="opus"',
    'audio/mp4; codecs="flac"',
    "audio/mpeg",
  ],
  maybe: ["video/mp4", "video/webm", "video/x-matroska", "application/vnd.apple.mpegurl"],
  mse: true,
});

/** What Safari on an iPhone answers. */
const IPHONE_TYPES = {
  types: [
    'video/mp4; codecs="avc1.640029"',
    'video/mp4; codecs="hvc1.1.6.L153.B0"',
    'video/mp4; codecs="hvc1.2.4.L153.B0"',
    'audio/mp4; codecs="mp4a.40.2"',
    'audio/mp4; codecs="ec-3"',
    'audio/mp4; codecs="ac-3"',
  ],
  maybe: ["video/mp4", "video/quicktime", "application/vnd.apple.mpegurl"],
  mse: false,
};

const iphone = browser({ ...IPHONE_TYPES, hdr: true });

/** An iPhone's HDR display whose Media Capabilities API answers HDR only once asked and waited for. */
const asking = (): MediaSupport => {
  const answers = new Map<"pq" | "hlg", boolean>();
  const questions = new Set<"pq" | "hlg">();

  return {
    ...browser({ ...IPHONE_TYPES, hdr: true }),
    hdrDecodes: (transfer) => {
      if (!answers.has(transfer)) questions.add(transfer);

      return answers.get(transfer);
    },
    answered: async () => {
      for (const transfer of questions) answers.set(transfer, true);
    },
  };
};

describe("detectCapabilities", () => {
  it("reads Chrome's codecs, plays MP4 and WebM directly, and leaves Matroska to HLS", () => {
    const capabilities = detectCapabilities(chrome);

    expect(capabilities.containers).toStrictEqual(["mp4", "webm"]);
    expect(capabilities.videoCodecs).toStrictEqual([
      { codec: "h264", maxLevel: 51, maxBitDepth: 8 },
      { codec: "av1", maxBitDepth: 10, dynamicRanges: [] },
      { codec: "vp9", maxBitDepth: 8 },
    ]);
    expect(capabilities.audioCodecs.map((support) => support.codec)).toStrictEqual([
      "aac",
      "mp3",
      "opus",
      "flac",
    ]);
    expect(capabilities.mse).toBe(true);
    expect(capabilities.hls).toBe(true);
  });

  it("reads an iPhone's native HLS, HEVC Main 10 with HDR, and Dolby audio", () => {
    const capabilities = detectCapabilities(iphone);

    expect(capabilities.mse).toBe(false);
    expect(capabilities.hls).toBe(true);
    expect(capabilities.containers).toStrictEqual(["mp4", "mov"]);
    expect(capabilities.videoCodecs).toStrictEqual([
      { codec: "h264", maxLevel: 41, maxBitDepth: 8 },
      { codec: "hevc", maxBitDepth: 10, dynamicRanges: ["hdr10", "hlg"] },
    ]);
    expect(capabilities.audioCodecs.map((support) => support.codec)).toStrictEqual([
      "aac",
      "ac3",
      "eac3",
    ]);
  });

  it("says which codecs decode power-efficiently, once the browser has answered", () => {
    const answered = browser({
      types: [
        'video/mp4; codecs="avc1.640033"',
        'video/mp4; codecs="hvc1.1.6.L153.B0"',
        'video/mp4; codecs="av01.0.08M.08"',
      ],
      mse: true,
      efficient: new Map([
        ['video/mp4; codecs="avc1.640033"', true],
        ['video/mp4; codecs="av01.0.08M.08"', false],
      ]),
    });

    expect(detectCapabilities(answered).videoCodecs).toStrictEqual([
      { codec: "h264", maxLevel: 51, maxBitDepth: 8, powerEfficient: true },
      { codec: "hevc", maxBitDepth: 8 },
      { codec: "av1", maxBitDepth: 8, powerEfficient: false },
    ]);
  });

  it("offers HDR only on HDR displays", () => {
    const sdr = detectCapabilities({
      canPlayType: iphone.canPlayType,
      isTypeSupported: iphone.isTypeSupported,
      hdrDisplay: false,
      powerEfficient: () => undefined,
      hdrDecodes: () => undefined,
      answered: iphone.answered,
    });

    expect(
      sdr.videoCodecs.find((support) => support.codec === "hevc")?.dynamicRanges,
    ).toStrictEqual([]);
  });

  it("plays Matroska directly only when the browser is sure", () => {
    const sure = browser({ types: ["video/x-matroska"], mse: true });

    expect(detectCapabilities(sure).containers).toStrictEqual(["mkv"]);
  });

  it("reports nothing playable for a browser that plays nothing", () => {
    const none = detectCapabilities(browser({ types: [], mse: false }));

    expect(none.containers).toStrictEqual([]);
    expect(none.videoCodecs).toStrictEqual([]);
    expect(none.hls).toBe(false);
    expect(none.mse).toBe(false);
  });
});

const stream = (mode: "direct" | "remux" | "transcode-software", codec: string) => ({
  mode,
  video: { codec, width: 1920, height: 1080, dynamicRange: "sdr" as const },
});

describe("the screen's HDR", () => {
  const both = new Map([
    ["pq", true],
    ["hlg", true],
  ] as const);

  it("lists HDR10 and HLG on an HDR display where HEVC Main 10 plays in each", () => {
    expect(
      detectCapabilities(browser({ ...IPHONE_TYPES, hdr: true, hdrDecodes: both })).hdrScreen,
    ).toStrictEqual(["hdr10", "hlg"]);
    expect(
      detectCapabilities(
        browser({
          ...IPHONE_TYPES,
          hdr: true,
          hdrDecodes: new Map([
            ["pq", true],
            ["hlg", false],
          ]),
        }),
      ).hdrScreen,
    ).toStrictEqual(["hdr10"]);
  });

  it("waits for the API's answers before playback, so a playback opened from a link declares them", async () => {
    expect(detectCapabilities(asking())).not.toHaveProperty("hdrScreen");
    expect((await answeredCapabilities(asking())).hdrScreen).toStrictEqual(["hdr10", "hlg"]);
  });

  it("lists none on an SDR display, before the API answers, or without HEVC Main 10", () => {
    expect(
      detectCapabilities(browser({ ...IPHONE_TYPES, hdr: false, hdrDecodes: both })),
    ).not.toHaveProperty("hdrScreen");
    expect(detectCapabilities(browser({ ...IPHONE_TYPES, hdr: true }))).not.toHaveProperty(
      "hdrScreen",
    );
    expect(
      detectCapabilities(
        browser({
          types: IPHONE_TYPES.types.filter((type) => !type.includes("hvc1.2.4")),
          mse: false,
          hdr: true,
          hdrDecodes: both,
        }),
      ),
    ).not.toHaveProperty("hdrScreen");
  });
});

describe("withoutFailedPath", () => {
  const capabilities = detectCapabilities(chrome);

  it("drops Dolby Vision first after a Dolby Vision stream failed, then the codec", () => {
    const declared = Struct.evolve(capabilities, {
      videoCodecs: (supports) => [
        ...supports,
        { codec: "hevc", maxBitDepth: 10, dynamicRanges: ["hdr10", "dolby-vision"] as const },
      ],
    });

    const failed = {
      mode: "remux" as const,
      video: { codec: "hevc", width: 1920, height: 1080, dynamicRange: "dolby-vision" as const },
    };

    const without = withoutFailedPath(declared, failed);

    expect(
      without?.videoCodecs.find((support) => support.codec === "hevc")?.dynamicRanges,
    ).toStrictEqual(["hdr10"]);
    expect(
      without && withoutFailedPath(without, failed)?.videoCodecs.map((support) => support.codec),
    ).not.toContain("hevc");
  });

  it("drops the screen's HDR first after a failed HDR encode, then the codec", () => {
    const hdrScreen = detectCapabilities(
      browser({
        ...IPHONE_TYPES,
        hdr: true,
        hdrDecodes: new Map([
          ["pq", true],
          ["hlg", true],
        ] as const),
      }),
    );

    const failed = {
      mode: "transcode-vaapi" as const,
      video: { codec: "hevc", width: 1920, height: 1080, dynamicRange: "hlg" as const },
    };

    const without = withoutFailedPath(hdrScreen, failed);

    expect(without?.hdrScreen).toStrictEqual(["hdr10"]);
    expect(without?.videoCodecs).toStrictEqual(hdrScreen.videoCodecs);
    expect(
      without && withoutFailedPath(without, failed)?.videoCodecs.map((support) => support.codec),
    ).not.toContain("hevc");
  });

  it("drops progressive playback after a failed direct file", () => {
    expect(withoutFailedPath(capabilities, stream("direct", "h264"))?.containers).toStrictEqual([]);
  });

  it("drops the copied codec after a failed remux, so the server transcodes", () => {
    const next = withoutFailedPath(capabilities, stream("remux", "av1"));

    expect(next?.videoCodecs.map((support) => support.codec)).toStrictEqual(["h264", "vp9"]);
  });

  it("drops an encoded codec other than H.264 after a failed transcode, so the server sends H.264", () => {
    const next = withoutFailedPath(capabilities, stream("transcode-software", "av1"));

    expect(next?.videoCodecs.map((support) => support.codec)).toStrictEqual(["h264", "vp9"]);
  });

  it("tries HEVC, then AV1 where it decodes efficiently, then H.264 in a browser that plays all three", () => {
    const hevc = 'video/mp4; codecs="hvc1.1.6.L153.B0"';
    const av1 = 'video/mp4; codecs="av01.0.08M.08"';

    const everything = detectCapabilities(
      browser({
        types: ['video/mp4; codecs="avc1.640033"', hevc, av1],
        mse: true,
        efficient: new Map([[av1, true]]),
      }),
    );

    // The media service picks by its own order, not the list's: on a GPU HEVC, then AV1 where the
    // client decodes it efficiently, then H.264; on the CPU H.264 while the client lists it.
    expect(
      everything.videoCodecs.map(({ codec, powerEfficient }) => [codec, powerEfficient]),
    ).toStrictEqual([
      ["h264", undefined],
      ["hevc", undefined],
      ["av1", true],
    ]);

    const withoutHevc = withoutFailedPath(everything, stream("transcode-software", "hevc"));

    expect(withoutHevc?.videoCodecs.map(({ codec }) => codec)).toStrictEqual(["h264", "av1"]);

    const withoutAv1 =
      withoutHevc && withoutFailedPath(withoutHevc, stream("transcode-software", "av1"));

    expect(withoutAv1?.videoCodecs.map(({ codec }) => codec)).toStrictEqual(["h264"]);
    expect(
      withoutAv1 && withoutFailedPath(withoutAv1, stream("transcode-software", "h264")),
    ).toBeNull();
  });

  it("has nothing left to drop after H.264 failed", () => {
    expect(withoutFailedPath(capabilities, stream("remux", "h264"))).toBeNull();
    expect(withoutFailedPath(capabilities, stream("transcode-software", "h264"))).toBeNull();
    expect(
      withoutFailedPath(
        Struct.evolve(capabilities, { containers: () => [] }),
        stream("direct", "h264"),
      ),
    ).toBeNull();
  });
});
