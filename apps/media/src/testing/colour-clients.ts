import type { ClientCapabilities } from "@lar-media/contracts/media-playback";

/** An iPhone, as its app declares it: HEVC with HDR10, HLG, and Dolby Vision, in MP4 or HLS. */
export const iphone: ClientCapabilities = {
  containers: ["mp4", "mov"],
  videoCodecs: [
    { codec: "h264", maxLevel: 52, maxBitDepth: 8 },
    {
      codec: "hevc",
      profiles: ["Main", "Main 10"],
      maxBitDepth: 10,
      dynamicRanges: ["hdr10", "hlg", "dolby-vision"],
    },
  ],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: true,
  mse: false,
};

/** A browser on an HDR display, as the web app declares it: HDR10 and HLG, no Dolby Vision. */
export const hdrBrowser: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [
    { codec: "h264", maxBitDepth: 8 },
    { codec: "hevc", maxBitDepth: 10, dynamicRanges: ["hdr10", "hlg"] },
  ],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

/** A browser on an SDR display: H.264 alone. */
export const sdrBrowser: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};
