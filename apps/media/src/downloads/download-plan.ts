import type {
  ClientCapabilities,
  DownloadQuality,
  PlaybackQuality,
  UnsupportedReason,
} from "@lar-media/contracts/media-playback";
import type { PlaybackMode } from "@lar-media/contracts/models/playback";
import { Data } from "effect";

import type { MediaProbe } from "../media/media-probe.ts";
import {
  AudioPlan,
  type AudioPlan as AudioPlanType,
  decideWithin,
  PlaybackPlan,
  VideoPlan,
  type VideoPlan as VideoPlanType,
} from "../playback/playback-decision.ts";
import type { CapabilitySnapshot } from "../playback/video-pipeline.ts";

const DOWNLOAD_CAPS: Readonly<Record<DownloadQuality, PlaybackQuality>> = {
  standard: { maxHeight: 720, maxBitrate: 4_000_000 },
  high: { maxHeight: 1080, maxBitrate: 10_000_000 },
};

const FILE_CONTAINERS: ReadonlySet<string> = new Set(["mp4", "mov"]);

const AAC_BITRATE = 192_000;

const COPIED_AUDIO_BITRATE = 1_600_000;

/** What a download is. */
export type DownloadPlan = Data.TaggedEnum<{
  /** The file as it is on disk. */
  Original: {};
  /** An MP4 the media service writes once: the video copied or encoded, the audio planned. */
  Mp4: {
    readonly mode: Exclude<PlaybackMode, "direct">;
    readonly video: VideoPlanType;
    readonly audio: AudioPlanType;
    /** An upper bound on the MP4's size, for space checks before it exists. */
    readonly estimatedBytes: number;
  };
  Unsupported: { readonly reason: UnsupportedReason };
}>;

/** Constructors and matchers for `DownloadPlan`. */
export const DownloadPlan = Data.taggedEnum<DownloadPlan>();

/** Inputs besides the probe, the client, and the quality. */
export interface DownloadOptions {
  /** ffmpeg stream index of the audio track to keep; the default track when absent. */
  readonly audioIndex: number | undefined;
  /** What this server's transcoder may use for the file; only its CPU rows are used. */
  readonly capabilities: CapabilitySnapshot;
  /** The source file's size on disk. */
  readonly sizeBytes: number;
}

/**
 * The client a download of `client`'s is planned for: its codecs, sizes, and MP4 and QuickTime
 * containers, and no HDR screen, so an encode keeps SDR: the file plays later, on whatever screen
 * the device has then.
 */
export const downloadClient = (client: ClientCapabilities): ClientCapabilities => ({
  containers: client.containers.filter((container) => FILE_CONTAINERS.has(container)),
  videoCodecs: client.videoCodecs,
  audioCodecs: client.audioCodecs,
  maxWidth: client.maxWidth,
  maxHeight: client.maxHeight,
  hls: true,
  mse: false,
});

/**
 * Chooses what `client` downloads of `probe` at `quality`, by the decision streams use, strictly
 * within the quality's size and bitrate. A file another audio track was asked for, or in a
 * container the device cannot open, is written as an MP4 even when its streams play as they are.
 * Encodes run in software: a download waits for no player, and the GPU stays free for streams.
 * The CPU encodes H.264 for a client that plays it, else HEVC or AV1, as it does for streams.
 */
export const decideDownload = (
  probe: MediaProbe,
  client: ClientCapabilities,
  quality: DownloadQuality,
  options: DownloadOptions,
): DownloadPlan => {
  const plan = decideWithin(probe, downloadClient(client), {
    audioIndex: options.audioIndex,
    capabilities: { ...options.capabilities, domains: [] },
    quality: DOWNLOAD_CAPS[quality],
  });

  return PlaybackPlan.$match(plan, {
    Direct: () => DownloadPlan.Original(),
    Unsupported: ({ reason }) => DownloadPlan.Unsupported({ reason }),
    Hls: ({ mode, video, audio }) => {
      const audioBits = AudioPlan.$match(audio, {
        None: () => 0,
        Copy: () => COPIED_AUDIO_BITRATE,
        Aac: () => AAC_BITRATE,
      });

      const estimatedBytes = VideoPlan.$match(video, {
        Copy: () =>
          options.sizeBytes +
          (AudioPlan.$is("Aac")(audio) ? (AAC_BITRATE * probe.durationSeconds) / 8 : 0),
        Encode: ({ output }) => ((output.bitrate + audioBits) * probe.durationSeconds) / 8,
      });

      return DownloadPlan.Mp4({ mode, video, audio, estimatedBytes: Math.ceil(estimatedBytes) });
    },
  });
};
