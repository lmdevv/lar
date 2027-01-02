/**
 * What this browser can play, as the media service's negotiation reads it, and how to narrow it
 * after a path failed. Browser answers are hints: `canPlayType` says "maybe" for containers it
 * often cannot play, so only a "probably" counts for progressive containers, while codecs count
 * when Media Source Extensions accept them. A path that fails anyway is dropped with
 * `withoutFailedPath` and playback renegotiates. Each codec found carries whether the Media
 * Capabilities API calls its decoding power-efficient (in hardware), once the browser has answered.
 * The screen's HDR formats (`hdrScreen`) are those the display shows as HDR (`(dynamic-range:
 * high)`) and the Media Capabilities API, asked with its HDR fields, says HEVC Main 10 plays in: a
 * browser that decodes HDR on an SDR screen asks for none, and the media service maps HDR to SDR.
 */
import type { ClientCapabilities, NegotiateResponse } from "@lar-media/contracts/media-playback";
import { Struct } from "effect";

/** The browser checks capability detection needs, so tests can describe any browser. */
export interface MediaSupport {
  /** `HTMLMediaElement.canPlayType`: `""`, `"maybe"`, or `"probably"`. */
  readonly canPlayType: (type: string) => string;
  /** `MediaSource.isTypeSupported` (or `ManagedMediaSource`), or null without Media Source Extensions. */
  readonly isTypeSupported: ((type: string) => boolean) | null;
  /** The display shows high dynamic range (`(dynamic-range: high)`). */
  readonly hdrDisplay: boolean;
  /**
   * Whether the browser decodes 1080p of a content type power-efficiently, as the Media
   * Capabilities API answers; undefined until it has answered, or without the API.
   */
  readonly powerEfficient: (type: string) => boolean | undefined;
  /**
   * Whether the browser plays 4K HEVC Main 10 in BT.2020 with `transfer`, PQ with HDR10's static
   * metadata or HLG, as the Media Capabilities API answers asked with its HDR fields; undefined
   * until it has answered, or without the API.
   */
  readonly hdrDecodes: (transfer: "pq" | "hlg") => boolean | undefined;
  /**
   * Settles once the Media Capabilities API has answered the questions that decide the screen's
   * HDR (`hdrDecodes`), or once waiting longer would hold playback back; never rejects.
   */
  readonly answered: () => Promise<void>;
}

type VideoCodecSupport = ClientCapabilities["videoCodecs"][number];

type AudioCodecSupport = ClientCapabilities["audioCodecs"][number];

const MAX_SIZE = { width: 3840, height: 2160 } as const;

/** H.264 at level 5.1, 5.0, 4.1, and 3.0, as `avc1` strings and ffprobe levels. */
const H264_LEVELS: ReadonlyArray<readonly [string, number]> = [
  ["avc1.640033", 51],
  ["avc1.640032", 50],
  ["avc1.640029", 41],
  ["avc1.42E01E", 30],
];

interface CodecProbe {
  readonly codec: string;
  readonly eightBit: string;
  readonly tenBit: string | null;
}

const VIDEO_PROBES: ReadonlyArray<CodecProbe> = [
  { codec: "hevc", eightBit: "hvc1.1.6.L153.B0", tenBit: "hvc1.2.4.L153.B0" },
  { codec: "av1", eightBit: "av01.0.08M.08", tenBit: "av01.0.08M.10" },
  { codec: "vp9", eightBit: "vp09.00.40.08", tenBit: "vp09.02.40.10" },
];

const AUDIO_PROBES: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["aac", ['audio/mp4; codecs="mp4a.40.2"']],
  ["mp3", ["audio/mpeg", 'audio/mp4; codecs="mp4a.6B"']],
  ["opus", ['audio/mp4; codecs="opus"', 'audio/webm; codecs="opus"']],
  ["flac", ['audio/mp4; codecs="flac"', "audio/flac"]],
  ["ac3", ['audio/mp4; codecs="ac-3"']],
  ["eac3", ['audio/mp4; codecs="ec-3"']],
  ["vorbis", ['audio/webm; codecs="vorbis"']],
];

const CONTAINER_PROBES: ReadonlyArray<readonly [ClientCapabilities["containers"][number], string]> =
  [
    ["mp4", "video/mp4"],
    ["mov", "video/quicktime"],
    ["webm", "video/webm"],
    ["mkv", "video/x-matroska"],
  ];

const videoType = (codecs: string): string => `video/mp4; codecs="${codecs}"`;

const decodes = (support: MediaSupport, type: string): boolean =>
  (support.isTypeSupported?.(type) ?? false) || support.canPlayType(type) === "probably";

/** `powerEfficient` for `type`, when the browser has answered for it. */
const efficiency = (
  support: MediaSupport,
  type: string,
): Pick<VideoCodecSupport, "powerEfficient"> => {
  const efficient = support.powerEfficient(type);

  return efficient === undefined ? {} : { powerEfficient: efficient };
};

const h264Support = (support: MediaSupport): VideoCodecSupport | null => {
  const level = H264_LEVELS.find(([codecs]) => decodes(support, videoType(codecs)));

  return level === undefined
    ? null
    : {
        codec: "h264",
        maxLevel: level[1],
        maxBitDepth: 8,
        ...efficiency(support, videoType(level[0])),
      };
};

const videoSupport = (support: MediaSupport, probe: CodecProbe): VideoCodecSupport | null => {
  const eightBit = videoType(probe.eightBit);

  if (!decodes(support, eightBit)) return null;

  const tenBit = probe.tenBit !== null && decodes(support, videoType(probe.tenBit));

  if (!tenBit) return { codec: probe.codec, maxBitDepth: 8, ...efficiency(support, eightBit) };

  return {
    codec: probe.codec,
    maxBitDepth: 10,
    dynamicRanges: support.hdrDisplay ? ["hdr10", "hlg"] : [],
    ...efficiency(support, eightBit),
  };
};

/** The HDR formats a screen shows, with the transfer the Media Capabilities API is asked about. */
const SCREEN_RANGES = [
  ["hdr10", "pq"],
  ["hlg", "hlg"],
] as const;

/**
 * The HDR formats this browser shows on its screen, when the display shows HDR and the browser
 * plays HEVC Main 10 (`hevc`): each the Media Capabilities API says it plays; none otherwise.
 */
const hdrScreenOf = (
  support: MediaSupport,
  hevc: VideoCodecSupport | undefined,
): Pick<ClientCapabilities, "hdrScreen"> => {
  if (!support.hdrDisplay || hevc?.maxBitDepth !== 10) return {};

  const shown = SCREEN_RANGES.flatMap(([range, transfer]) =>
    support.hdrDecodes(transfer) === true ? [range] : [],
  );

  return shown.length === 0 ? {} : { hdrScreen: shown };
};

const audioSupport = (support: MediaSupport): ReadonlyArray<AudioCodecSupport> =>
  AUDIO_PROBES.flatMap(([codec, types]) =>
    types.some((type) => decodes(support, type)) ? [{ codec, maxChannels: 8 }] : [],
  );

/**
 * The capabilities to negotiate with. HLS counts as native when the element plays it and Media
 * Source Extensions are missing (as on iPhones before ManagedMediaSource); with MSE, hls.js plays
 * it instead, which reports precise errors.
 */
export const detectCapabilities = (support: MediaSupport): ClientCapabilities => {
  const h264 = h264Support(support);

  const others = VIDEO_PROBES.flatMap((probe) => {
    const found = videoSupport(support, probe);

    return found === null ? [] : [found];
  });

  const mse = support.isTypeSupported !== null;

  return {
    containers: CONTAINER_PROBES.flatMap(([container, type]) =>
      support.canPlayType(type) === "probably" ||
      (container !== "mkv" && support.canPlayType(type) === "maybe")
        ? [container]
        : [],
    ),
    videoCodecs: h264 === null ? others : [h264, ...others],
    audioCodecs: audioSupport(support),
    maxWidth: MAX_SIZE.width,
    maxHeight: MAX_SIZE.height,
    hls: support.canPlayType("application/vnd.apple.mpegurl") !== "",
    mse,
    ...hdrScreenOf(
      support,
      others.find((found) => found.codec === "hevc"),
    ),
  };
};

/**
 * The capabilities to start playback with: a first detection asks the Media Capabilities API what
 * it needs, and the second reads the answers that decide the screen's HDR
 * (`MediaSupport.answered`), so a playback opened straight from a link declares the screen's HDR
 * as one opened after the title page does.
 */
export const answeredCapabilities = async (support: MediaSupport): Promise<ClientCapabilities> => {
  detectCapabilities(support);
  await support.answered();

  return detectCapabilities(support);
};

/**
 * The capabilities without the path that just failed, so renegotiating picks the next rung: a
 * failed direct file drops progressive playback; a failed Dolby Vision stream drops Dolby Vision
 * from what the client declares for its codec, so the service converts it or copies its base layer
 * (a player may decode the codec and not Dolby Vision, as the iOS simulator decodes HEVC); a
 * failed HDR encode drops its range from the screen's (`hdrScreen`), so the service encodes the same
 * codec in SDR, tone-mapped as for an SDR screen; and a failed stream, copied or encoded, drops its
 * video codec, so a copy becomes an encode and an HEVC or AV1 encode becomes whichever codec the
 * media service picks from the rest. H.264 is never dropped: it is the codec every encode falls
 * back to. Null when nothing is left to drop.
 */
export const withoutFailedPath = (
  capabilities: ClientCapabilities,
  stream: Pick<NegotiateResponse, "mode" | "video">,
): ClientCapabilities | null => {
  if (stream.mode === "direct") {
    return capabilities.containers.length === 0
      ? null
      : Struct.evolve(capabilities, { containers: () => [] });
  }

  if (stream.video.dynamicRange === "dolby-vision") {
    const declared = capabilities.videoCodecs.some(
      (support) =>
        support.codec === stream.video.codec &&
        support.dynamicRanges?.includes("dolby-vision") === true,
    );

    if (declared) {
      return Struct.evolve(capabilities, {
        videoCodecs: (supports) =>
          supports.map((support) =>
            support.codec === stream.video.codec
              ? {
                  ...support,
                  dynamicRanges: (support.dynamicRanges ?? []).filter(
                    (range) => range !== "dolby-vision",
                  ),
                }
              : support,
          ),
      });
    }
  }

  const range = stream.video.dynamicRange;

  if (
    stream.mode.startsWith("transcode-") &&
    (range === "hdr10" || range === "hlg") &&
    capabilities.hdrScreen?.includes(range) === true
  ) {
    return Struct.evolve(capabilities, {
      hdrScreen: (shown) => shown?.filter((screenRange) => screenRange !== range),
    });
  }

  if (stream.video.codec === "h264") return null;

  const videoCodecs = capabilities.videoCodecs.filter(
    (support) => support.codec !== stream.video.codec,
  );

  return videoCodecs.length === capabilities.videoCodecs.length
    ? null
    : Struct.evolve(capabilities, { videoCodecs: () => videoCodecs });
};
