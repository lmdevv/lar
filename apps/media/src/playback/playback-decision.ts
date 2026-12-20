import {
  canonicalCodec as canonical,
  decodesAudio,
  decodesVideo,
  playableAs,
  videoSupport,
} from "@lar-media/contracts/direct-play";
import type {
  ClientCapabilities,
  PlaybackQuality,
  UnsupportedReason,
} from "@lar-media/contracts/media-playback";
import type { PlaybackMode } from "@lar-media/contracts/models/playback";
import { Data, Result } from "effect";

import type { AudioTrack, MediaProbe, VideoStream } from "../media/media-probe.ts";
import { burnableText } from "../subtitles/burned-text.ts";
import { highestLevel } from "./output-levels.ts";
import { convertible, keptRange } from "./source-colours.ts";
import {
  type CapabilitySnapshot,
  encodeDomain,
  type Instead,
  planVideo,
  sourceOf,
  tableBitrate,
  type VideoIntent,
  type VideoOutput,
  type VideoPipeline,
} from "./video-pipeline.ts";
import {
  type Burn,
  type Colour,
  type HdrRange,
  Op,
  type OutputCodec,
  type OutputTarget,
  SDR_BT709,
  type TextSubtitle,
  toneMapsTo,
} from "./video-ops.ts";

/**
 * What a copy keeps of Dolby Vision: `none` for a stream that is not Dolby Vision; `base` sends a
 * Dolby Vision stream's base layer alone, its configuration record, RPU, and enhancement layer
 * removed; `compatible` keeps its configuration over a base layer other players show; `only` keeps
 * it in Dolby Vision's own sample entry, for a stream with no other format (profile 5).
 */
export type DolbyVisionCopy = "none" | "base" | "compatible" | "only";

/** What happens to the video stream. */
export type VideoPlan = Data.TaggedEnum<{
  Copy: { readonly dolbyVision: DolbyVisionCopy };
  Encode: {
    /** What the decision asked for: a replacement plans from it again and never relaxes it. */
    readonly intent: VideoIntent;
    readonly output: VideoOutput;
    readonly pipeline: VideoPipeline;
    /** The steps that run a fallback row, and why (`PlannedVideo.instead`). */
    readonly instead: ReadonlyArray<Instead>;
  };
}>;

/** Constructors and matchers for `VideoPlan`. */
export const VideoPlan = Data.taggedEnum<VideoPlan>();

/** What happens to the selected audio track. */
export type AudioPlan = Data.TaggedEnum<{
  None: {};
  Copy: { readonly index: number };
  /** Stereo AAC LC. */
  Aac: { readonly index: number };
}>;

/** Constructors and matchers for `AudioPlan`. */
export const AudioPlan = Data.taggedEnum<AudioPlan>();

/** The chosen rung. */
export type PlaybackPlan = Data.TaggedEnum<{
  Direct: { readonly audioIndex: number | undefined };
  Hls: {
    readonly mode: Exclude<PlaybackMode, "direct">;
    readonly video: VideoPlan;
    readonly audio: AudioPlan;
  };
  Unsupported: { readonly reason: UnsupportedReason };
}>;

/** Constructors and matchers for `PlaybackPlan`. */
export const PlaybackPlan = Data.taggedEnum<PlaybackPlan>();

/** A subtitle track a viewer asked to have drawn into the picture. */
export type BurnRequest = Data.TaggedEnum<{
  /** An embedded image subtitle, by its ffmpeg stream index. */
  Image: { readonly stream: number };
  /** A text track, embedded or a sidecar, that libass draws. */
  Text: { readonly subtitle: Omit<TextSubtitle, "storage"> };
  /** A track the file does not have, or one that cannot be drawn in. */
  Refused: {};
}>;

/** Constructors and matchers for `BurnRequest`. */
export const BurnRequest = Data.taggedEnum<BurnRequest>();

/** What an encode is asked to fit: the viewer's cap and a subtitle to burn in. */
export interface EncodeRequest {
  /** The viewer's quality cap; none plays the best the client takes. */
  readonly quality?: PlaybackQuality | undefined;
  /** A subtitle track to draw into the picture. */
  readonly burnSubtitle?: BurnRequest | undefined;
}

/** Inputs besides the probe and the client. */
export interface DecisionOptions extends EncodeRequest {
  /** ffmpeg stream index of the requested audio track; the default track when absent. */
  readonly audioIndex: number | undefined;
  /** What this server's transcoder may use for this file. */
  readonly capabilities: CapabilitySnapshot;
  /**
   * Whether the video may be copied (remux, audio-only transcode); false when the session must
   * encode, such as while the file's keyframes are still being indexed. Direct play is unaffected.
   */
  readonly copyVideo?: boolean;
  /** The source file's size on disk, used to derive average bitrate when the probe has none. */
  readonly sizeBytes?: number | undefined;
}

/** The shortest picture a bitrate-capped encode drops to, in lines. */
const LOWEST_HEIGHT = 480;

/** The picture heights an encode steps down through, tallest first. */
export const RUNG_HEIGHTS: ReadonlyArray<number> = [2160, 1440, 1080, 720, LOWEST_HEIGHT];

/**
 * The least share of a rung's table bitrate (`tableBitrate`) an encode of that height may run at:
 * a rung fits a bitrate of at least this much of its table rate, and the encoder then runs it at
 * that bitrate.
 */
export const RUNG_SHARE = 0.75;

/**
 * The file's average bitrate in bits per second: what its probe read, else its `sizeBytes` over
 * its duration; none when neither gives a positive duration.
 */
export const effectiveBitrate = (probe: MediaProbe, sizeBytes?: number): number | undefined =>
  probe.bitRate ??
  (sizeBytes !== undefined && probe.durationSeconds > 0
    ? (sizeBytes * 8) / probe.durationSeconds
    : undefined);

/**
 * The tallest of `RUNG_HEIGHTS` whose encode `tableBitrate` gives no more than `maxBitrate` over
 * `RUNG_SHARE` for `codec`, else the lowest rung (`480`).
 */
export const rungHeightFor = (maxBitrate: number, codec: OutputCodec): number =>
  RUNG_HEIGHTS.find((height) => tableBitrate(height, codec) * RUNG_SHARE <= maxBitrate) ??
  LOWEST_HEIGHT;

const HLS_VIDEO_CODECS: ReadonlySet<string> = new Set(["h264", "hevc", "av1", "vp9"]);

const HLS_AUDIO_CODECS: ReadonlySet<string> = new Set([
  "aac",
  "mp3",
  "ac3",
  "eac3",
  "opus",
  "flac",
  "alac",
]);

const SOFTWARE_MAX = { width: 1920, height: 1080 } as const;

type VideoCodecSupport = ClientCapabilities["videoCodecs"][number];

/** The profile, as ffprobe names it, of each codec's 8-bit SDR encode. */
const OUTPUT_PROFILES: Readonly<Record<OutputCodec, string>> = {
  h264: "High",
  hevc: "Main",
  av1: "Main",
};

/** What `client` says of `codec`, when it plays that codec's 8-bit SDR encode in its profile. */
const playable = (
  client: ClientCapabilities,
  codec: OutputCodec,
): VideoCodecSupport | undefined => {
  const support = videoSupport(client, codec);
  const profile = OUTPUT_PROFILES[codec].toLowerCase();

  return support !== undefined &&
    (support.profiles === undefined ||
      support.profiles.some((listed) => listed.toLowerCase() === profile))
    ? support
    : undefined;
};

/** HEVC's profile for HDR, as ffprobe names it. */
const HDR_PROFILE = "main 10";

/**
 * What `client` says of HEVC when it keeps `range` from an HDR source: it plays HEVC Main 10 at 10
 * bits in that range (`dynamicRanges`), and its screen shows it now (`hdrScreen`). A client that
 * decodes HDR on an SDR screen leaves the screen out, and gets the service's SDR.
 */
const playsHdr = (client: ClientCapabilities, range: HdrRange): VideoCodecSupport | undefined => {
  const support = videoSupport(client, "hevc");

  return support !== undefined &&
    (support.profiles === undefined ||
      support.profiles.some((listed) => listed.toLowerCase() === HDR_PROFILE)) &&
    (support.maxBitDepth ?? 8) >= 10 &&
    (support.dynamicRanges ?? []).includes(range) &&
    (client.hdrScreen ?? []).includes(range)
    ? support
    : undefined;
};

/**
 * What an encode for `client` may produce, the most wanted first: HEVC Main 10 in `kept`, the
 * source's own HDR (`keptRange`), when the client plays it and its screen shows it; HEVC when the
 * client plays it; AV1 when it decodes AV1 in hardware, or plays neither HEVC nor H.264; H.264
 * last, the broad fallback. The SDR targets follow the HDR one, so a chain that cannot keep HDR
 * (no proven 10-bit encoder, a subtitle drawn in, a failed run) maps to SDR within the same
 * intent. A CPU encodes H.264 when the client plays it, as software HEVC and AV1 cost several
 * times its CPU for a live stream, and HEVC (HDR included) or AV1 only for a client without H.264.
 * Each SDR target carries the level the client declared for its codec, which HEVC and AV1 encodes
 * fit; H.264 has no level table, so its declared level limits nothing. The HDR target carries the
 * declared level, else HEVC's highest, so its encode always states the lowest level that holds it,
 * which the multivariant playlist names. Empty when the client plays none.
 */
export const outputTargets = (
  client: ClientCapabilities,
  kept: HdrRange | undefined,
): ReadonlyArray<OutputTarget> => {
  const h264 = playable(client, "h264");
  const hevc = playable(client, "hevc");
  const av1 = playable(client, "av1");
  const hdr = kept === undefined ? undefined : playsHdr(client, kept);

  const cpuEncode = (codec: OutputCodec) =>
    codec === "h264" || h264 === undefined ? "allowed" : "refused";

  const av1Wanted =
    av1 !== undefined &&
    (av1.powerEfficient === true || (hevc === undefined && h264 === undefined));

  const wanted: ReadonlyArray<readonly [OutputCodec, VideoCodecSupport | undefined]> = [
    ["hevc", hevc],
    ["av1", av1Wanted ? av1 : undefined],
    ["h264", h264],
  ];

  const sdr = wanted.flatMap(([codec, support]): ReadonlyArray<OutputTarget> =>
    support === undefined
      ? []
      : [
          {
            codec,
            depth: 8,
            colour: "sdr",
            cpuEncode: cpuEncode(codec),
            level: support.maxLevel,
          },
        ],
  );

  return hdr === undefined || kept === undefined
    ? sdr
    : [
        {
          codec: "hevc",
          depth: 10,
          colour: kept,
          cpuEncode: cpuEncode("hevc"),
          level: hdr.maxLevel ?? highestLevel("hevc"),
        },
        ...sdr,
      ];
};

/**
 * The audio track `index` of `probe`, else its default track, else its first; none for a file
 * without audio, `missing` when it has no track `index`.
 */
export const selectAudio = (
  probe: MediaProbe,
  index: number | undefined,
): AudioTrack | undefined | "missing" => {
  if (index !== undefined) return probe.audio.find((track) => track.index === index) ?? "missing";

  return probe.audio.find((track) => track.default) ?? probe.audio[0];
};

const exceeds = (
  probe: MediaProbe,
  video: VideoStream,
  quality: PlaybackQuality | undefined,
  sizeBytes: number | undefined,
): boolean => {
  if (quality === undefined) return false;

  if (quality.maxHeight !== undefined && video.height > quality.maxHeight) return true;

  if (quality.maxBitrate === undefined) return false;

  const bitrate = effectiveBitrate(probe, sizeBytes);

  return bitrate !== undefined && bitrate > quality.maxBitrate;
};

/**
 * Whether `request` names a subtitle this file can have drawn in: one of its image tracks, or a
 * text track the caller found among its embedded tracks or its sidecars, in a codec ffmpeg can
 * write as ASS.
 */
const burnable = (probe: MediaProbe, request: BurnRequest): boolean =>
  BurnRequest.$match(request, {
    Image: ({ stream }) =>
      probe.subtitles.some((track) => track.index === stream && track.kind === "bitmap"),
    Text: ({ subtitle }) => burnableText(subtitle.codec),
    Refused: () => false,
  });

/**
 * Chooses how to deliver `probe` to `client`. A quality cap that would need an encode this host
 * cannot do (HDR without tone mapping, a client that plays nothing it encodes to) is dropped, so
 * the viewer still gets the source rather than nothing; a subtitle to burn in is not, as nothing
 * else shows it.
 */
export const decidePlayback = (
  probe: MediaProbe,
  client: ClientCapabilities,
  options: DecisionOptions,
): PlaybackPlan => {
  const plan = decideWithin(probe, client, options);

  return PlaybackPlan.$is("Unsupported")(plan) && options.quality !== undefined
    ? decideWithin(probe, client, { ...options, quality: undefined })
    : plan;
};

/**
 * Chooses how to deliver `probe` to `client` strictly within the viewer's cap: a cap this host
 * cannot encode within leaves `Unsupported`. Downloads use this, as their quality is a size limit.
 */
export const decideWithin = (
  probe: MediaProbe,
  client: ClientCapabilities,
  options: DecisionOptions,
): PlaybackPlan => {
  const { video } = probe;

  if (video === undefined) return PlaybackPlan.Unsupported({ reason: "no-video-stream" });
  const audio = selectAudio(probe, options.audioIndex);

  if (audio === "missing") return PlaybackPlan.Unsupported({ reason: "audio-track-not-found" });

  const burnSubtitle = options.burnSubtitle;

  if (burnSubtitle !== undefined && !burnable(probe, burnSubtitle)) {
    return PlaybackPlan.Unsupported({ reason: "subtitle-not-burnable" });
  }

  const defaultAudio = probe.audio.find((track) => track.default) ?? probe.audio[0];

  const mustEncode =
    burnSubtitle !== undefined || exceeds(probe, video, options.quality, options.sizeBytes);

  // A direct play serves the original bytes, a copy remuxes them: the shared check decides each.
  const directOk = decodesVideo(client, video, "stored") && !mustEncode;
  const copyOk = decodesVideo(client, video, "copied") && !mustEncode;
  const audioOk = audio === undefined || decodesAudio(client, audio);

  // Browsers play the file's default audio track; another track needs HLS.
  if (
    client.containers.includes(probe.container) &&
    directOk &&
    audioOk &&
    audio?.index === defaultAudio?.index
  ) {
    return PlaybackPlan.Direct({ audioIndex: audio?.index });
  }

  if (!client.hls && !client.mse)
    return PlaybackPlan.Unsupported({ reason: "no-adaptive-streaming" });

  if (probe.durationSeconds <= 0) return PlaybackPlan.Unsupported({ reason: "unknown-duration" });

  const audioPlan = hlsAudioPlan(client, audio);

  if (copyOk && HLS_VIDEO_CODECS.has(canonical(video.codec)) && options.copyVideo !== false) {
    const copy = VideoPlan.Copy({ dolbyVision: dolbyVisionCopyOf(video, client) });

    return PlaybackPlan.Hls({ mode: modeOf(copy, audioPlan), video: copy, audio: audioPlan });
  }

  if (!convertible(video))
    return PlaybackPlan.Unsupported({ reason: "dolby-vision-not-convertible" });
  const intent = encodeIntent(probe, video, client, options);

  const encoded =
    intent === undefined
      ? Result.fail<UnsupportedReason>("no-transcode-target")
      : replan(video, intent, options.capabilities);

  return Result.match(encoded, {
    onSuccess: (plan) =>
      PlaybackPlan.Hls({ mode: modeOf(plan, audioPlan), video: plan, audio: audioPlan }),
    onFailure: (reason) => PlaybackPlan.Unsupported({ reason }),
  });
};

/**
 * What an HLS stream for `client` sends of `audio`: a copy when the client decodes its codec and
 * HLS carries it, else stereo AAC; nothing for a file without audio.
 */
export const hlsAudioPlan = (
  client: ClientCapabilities,
  audio: AudioTrack | undefined,
): AudioPlan =>
  audio === undefined
    ? AudioPlan.None()
    : decodesAudio(client, audio) && HLS_AUDIO_CODECS.has(canonical(audio.codec))
      ? AudioPlan.Copy({ index: audio.index })
      : AudioPlan.Aac({ index: audio.index });

/**
 * How a copy of `video` for `client` states its Dolby Vision: its configuration is kept for a
 * client that declares Dolby Vision for the codec where the shared check copies it as Dolby Vision
 * (not profile 7), over a base layer other players show (`compatible`) or as Dolby Vision alone
 * (`only`, profile 5); any other copy of Dolby Vision is its base layer (`base`). A stream whose
 * probe predates the colour description is copied as it is (`none`), as before.
 */
const dolbyVisionCopyOf = (video: VideoStream, client: ClientCapabilities): DolbyVisionCopy => {
  // A probe without colour (probe revision 2's) is copied as it is, its record dropped.
  if (video.dynamicRange !== "dolby-vision" || video.colour === undefined) return "none";

  const declared = (videoSupport(client, video.codec)?.dynamicRanges ?? []).includes(
    "dolby-vision",
  );

  const copied = playableAs(video, "copied");

  if (!declared || !copied.includes("dolby-vision")) return "base";

  return copied.length > 1 ? "compatible" : "only";
};

/**
 * What an encode of `video` for `client` asks for: the client's targets (`outputTargets`), the
 * source's own HDR first where the table keeps it and the client shows it, each SDR target
 * tone-mapped from an HDR source, within the client's size and the viewer's cap, the CPU within
 * 1920x1080. A subtitle to draw in stays in the intent: no row draws one on HDR frames, so its
 * chain maps to SDR. Undefined when the client plays nothing the transcoder encodes to.
 */
/**
 * The HDR an encode of `video` may keep (`keptRange`); none for a source whose frame rate the probe
 * could not read, which plays as SDR from its media playlist: Apple's players refuse an HDR
 * variant that states no `FRAME-RATE` (HLS authoring specification 9.15), and there is no rate to
 * state.
 */
const keepableRange = (video: VideoStream) =>
  video.frameRate === undefined ? undefined : keptRange(video);

export const encodeIntent = (
  probe: MediaProbe,
  video: VideoStream,
  client: ClientCapabilities,
  request: EncodeRequest,
): VideoIntent | undefined => {
  const targets = outputTargets(client, keepableRange(video));
  const [first] = targets;

  if (first === undefined) return undefined;

  const qualityHeight =
    request.quality?.maxHeight ??
    (request.quality?.maxBitrate === undefined
      ? Number.POSITIVE_INFINITY
      : rungHeightFor(request.quality.maxBitrate, first.codec));

  return {
    targets,
    frameRate: video.frameRate,
    bounds: {
      width: client.maxWidth,
      height: Math.min(client.maxHeight, qualityHeight),
    },
    cpuEncodeBounds: SOFTWARE_MAX,
    maxBitrate: request.quality?.maxBitrate,
    burn:
      request.burnSubtitle === undefined ? undefined : burnOf(probe, video, request.burnSubtitle),
  };
};

/**
 * The operation that draws `request` into `video`'s picture: an image track read from the file as
 * frames of its own, or a text track libass draws at the source's size; none for a refused one.
 */
const burnOf = (probe: MediaProbe, video: VideoStream, request: BurnRequest): Burn | undefined =>
  BurnRequest.$match(request, {
    Image: ({ stream }): Burn | undefined => {
      const subtitle = probe.subtitles.find((track) => track.index === stream);

      return subtitle === undefined
        ? undefined
        : Op.BurnImage({
            subtitle: {
              input: 0,
              stream: subtitle.index,
              codec: subtitle.codec,
              frame: {
                memory: "cpu",
                device: undefined,
                colour: SDR_BT709,
                depth: 8,
                pixelFormat: "pal8",
                scan: "progressive",
                width: video.width,
                height: video.height,
              },
            },
          });
    },
    Text: ({ subtitle }): Burn =>
      Op.BurnText({
        subtitle: { ...subtitle, storage: { width: video.width, height: video.height } },
      }),
    Refused: (): Burn | undefined => undefined,
  });

/**
 * Plans `intent` for `video` again from `capabilities`, as a replacement after a failure does: the
 * same output intent and caps, never relaxed, and always an encode.
 */
export const replan = (
  video: VideoStream,
  intent: VideoIntent,
  capabilities: CapabilitySnapshot,
): Result.Result<Extract<VideoPlan, { readonly _tag: "Encode" }>, UnsupportedReason> => {
  const source = sourceOf(video);

  return Result.match(planVideo(source, intent, capabilities), {
    onSuccess: ({ output, pipeline, instead }) =>
      Result.succeed(VideoPlan.Encode({ intent, output, pipeline, instead })),
    onFailure: () => Result.fail(refusalOf(source.colour, video, intent, capabilities)),
  });
};

/**
 * The refusals of the encode rung: what `replan` answers when no chain this server proved plans,
 * so a decision made before any evidence that ends in one of them must be made again from it.
 */
export const ENCODE_REFUSALS: ReadonlySet<UnsupportedReason> = new Set([
  "no-transcode-target",
  "hdr-tone-mapping-requires-hardware",
  "dolby-vision-not-convertible",
]);

/**
 * Why `intent` cannot be planned for `video`: the subtitle alone, Dolby Vision whose picture only
 * its RPU gives, an HDR source no tone map this server proved takes, or no target at all.
 */
const refusalOf = (
  colour: Colour,
  video: VideoStream,
  intent: VideoIntent,
  capabilities: CapabilitySnapshot,
): UnsupportedReason => {
  if (drawsNoSubtitle(video, intent, capabilities)) return "subtitle-not-burnable";

  if (!intent.targets.some((target) => toneMapsTo(colour, target))) return "no-transcode-target";

  return colour.signal === "dovi"
    ? "dolby-vision-not-convertible"
    : "hdr-tone-mapping-requires-hardware";
};

/**
 * Whether the subtitle alone keeps `intent` from planning: the same encode without it plans. No
 * row this build proved draws it then, as on a build without libass (`subtitles`).
 */
const drawsNoSubtitle = (
  video: VideoStream,
  intent: VideoIntent,
  capabilities: CapabilitySnapshot,
): boolean =>
  intent.burn !== undefined &&
  Result.isSuccess(planVideo(sourceOf(video), { ...intent, burn: undefined }, capabilities));

/**
 * How a plan delivers the file, the one place the mode comes from: copied video is a remux, or an
 * audio transcode when the audio is converted; encoded video is named for the domain its encoder
 * runs in, software for the CPU.
 */
export const modeOf = (video: VideoPlan, audio: AudioPlan): Exclude<PlaybackMode, "direct"> =>
  VideoPlan.$match(video, {
    Copy: () => (AudioPlan.$is("Aac")(audio) ? "audio-transcode" : "remux"),
    Encode: ({ pipeline }) => {
      const domain = encodeDomain(pipeline);

      return domain === "cpu" ? "transcode-software" : (`transcode-${domain}` as const);
    },
  });
