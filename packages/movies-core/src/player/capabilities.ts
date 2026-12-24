/**
 * What AVPlayer on Apple devices plays, as the media service's negotiation reads it. AVPlayer has
 * no runtime codec query like a browser's `canPlayType`, so these are fixed hardware profiles for
 * iOS 17+, Apple TV HD (1080p H.264 level 4.2), and Apple TV 4K (4K HEVC Main 10 with HDR10, HLG,
 * and Dolby Vision). A file in another container (MKV, WebM, AVI) arrives remuxed into HLS.
 * AVPlayer decodes HDR on any HDR-capable hardware and maps it to SDR on an SDR screen, so what
 * the screen shows is asked of AVFoundation when the player opens (`capabilitiesOn`).
 */
import type { ClientCapabilities } from "@lar-media/contracts/media-playback";

/** H.264 level 5.2 in ffprobe units. */
const H264_MAX_LEVEL = 52;

/** H.264 level 4.2 in ffprobe units, Apple TV HD's hardware ceiling. */
const H264_HD_MAX_LEVEL = 42;

const APPLE_AUDIO_CODECS = [
  { codec: "aac", maxChannels: 8 },
  { codec: "ac3", maxChannels: 6 },
  { codec: "eac3", maxChannels: 8 },
  { codec: "mp3", maxChannels: 2 },
  { codec: "flac", maxChannels: 8 },
  { codec: "alac", maxChannels: 8 },
  { codec: "opus", maxChannels: 8 },
] as const;

/** The capabilities every negotiation from an iOS app sends, and on an HDR screen `capabilitiesOn`'s. */
export const IOS_CAPABILITIES = {
  containers: ["mp4", "mov"],
  videoCodecs: [
    { codec: "h264", maxLevel: H264_MAX_LEVEL, maxBitDepth: 8, powerEfficient: true },
    {
      codec: "hevc",
      profiles: ["Main", "Main 10"],
      maxBitDepth: 10,
      dynamicRanges: ["hdr10", "hlg", "dolby-vision"],
      powerEfficient: true,
    },
  ],
  audioCodecs: APPLE_AUDIO_CODECS,
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: false,
} as const satisfies ClientCapabilities;

/**
 * Conservative capabilities for Apple TV HD (`AppleTV5,3`) and unidentified tvOS models: 1080p
 * H.264 up to level 4.2 without hardware 4K HEVC.
 */
export const TVOS_HD_CAPABILITIES = {
  containers: ["mp4", "mov"],
  videoCodecs: [
    { codec: "h264", maxLevel: H264_HD_MAX_LEVEL, maxBitDepth: 8, powerEfficient: true },
  ],
  audioCodecs: APPLE_AUDIO_CODECS,
  maxWidth: 1920,
  maxHeight: 1080,
  hls: true,
  mse: false,
} as const satisfies ClientCapabilities;

/** Capabilities for Apple TV 4K (`AppleTV6,2` and newer): 4K HEVC Main 10 with HDR10, HLG, and Dolby Vision. */
export const TVOS_4K_CAPABILITIES = {
  ...IOS_CAPABILITIES,
} as const satisfies ClientCapabilities;

const APPLE_TV_MODEL = /^AppleTV(?<major>\d+),/u;

/**
 * Whether an Apple hardware identifier (such as `expo-device`'s `modelId`) is an Apple TV 4K
 * (`AppleTV6,2` or newer). Returns `false` for Apple TV HD (`AppleTV5,3`) and unknown identifiers
 * so negotiation falls back to `TVOS_HD_CAPABILITIES`.
 */
export const isAppleTv4K = (modelId: string | null | undefined): boolean => {
  if (modelId === null || modelId === undefined) return false;

  const major = APPLE_TV_MODEL.exec(modelId)?.groups?.["major"];

  return major !== undefined && Number(major) >= 6;
};

/**
 * The capabilities a player negotiates with for `platform` and `screenShowsHdr`:
 * - On `"ios"`: `IOS_CAPABILITIES`, adding `hdrScreen: ["hdr10", "hlg"]` when `screenShowsHdr`.
 * - On `"tvos"`: `TVOS_4K_CAPABILITIES` when `tv4k` is true, else conservative
 *   `TVOS_HD_CAPABILITIES` (which never advertises `hdrScreen`).
 */
export const capabilitiesOn = (
  screenShowsHdr: boolean,
  platform: "ios" | "tvos" = "ios",
  tv4k = false,
): ClientCapabilities => {
  if (platform === "tvos") {
    if (!tv4k) return TVOS_HD_CAPABILITIES;

    return screenShowsHdr
      ? { ...TVOS_4K_CAPABILITIES, hdrScreen: ["hdr10", "hlg"] }
      : TVOS_4K_CAPABILITIES;
  }

  return screenShowsHdr ? { ...IOS_CAPABILITIES, hdrScreen: ["hdr10", "hlg"] } : IOS_CAPABILITIES;
};
