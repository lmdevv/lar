/**
 * What the transcoder does with each kind of source colour, as one table (`COLOUR_DECISIONS`) that
 * its test prints: whether the original may be copied and what a client must declare for it (the
 * shared direct-play check, `playableAs`), what a copy keeps of a Dolby Vision configuration, the
 * signal its decoded frames carry, which picks the tone map and which HDR an encode may keep
 * (`keptRange`), and how an encode reaches SDR. The rows read the signal; nothing else branches on
 * a kind of source.
 */
import {
  type BaseRange,
  canonicalCodec,
  dolbyVisionBase,
  playableAs,
} from "@lar-media/contracts/direct-play";
import type { DynamicRange } from "@lar-media/contracts/media-playback";

import type { VideoStream } from "../media/media-probe.ts";
import type { Colour, HdrRange, Signal } from "./video-ops.ts";

/** Each kind of source colour the table decides for, in the table's order. */
export const SOURCE_KINDS = [
  "sdr",
  "sdr-bt601",
  "sdr-bt2020",
  "sdr-full-range",
  "hdr10",
  "hdr10plus",
  "hlg",
  "dolby-vision-5",
  "dolby-vision-7",
  "dolby-vision-8.1",
  "dolby-vision-8.2",
  "dolby-vision-8.4",
  "dolby-vision-other",
  "dolby-vision-no-record",
  "dolby-vision-unread",
] as const;

/** A kind of source colour. */
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** What the transcoder does with one kind of source. */
export interface ColourDecision {
  /** The source, in words. */
  readonly about: string;
  /**
   * A stream of this kind, as the probe reads it, from which the table's direct-play and copy rules
   * are printed.
   */
  readonly example: Pick<
    VideoStream,
    "codec" | "dynamicRange" | "dolbyVision" | "dolbyVisionRpu" | "colour"
  >;
  /**
   * What a copy (remux) for a client that declares Dolby Vision keeps of the stream's Dolby Vision
   * configuration: `kept` writes it into the output, so the player applies the RPU; `dropped`
   * sends the base layer as a plain stream; `none` for a stream without one.
   */
  readonly dolbyVisionCopy: "kept" | "dropped" | "none";
  /** What its decoded frames carry, which picks the tone map, if any. */
  readonly signal: Signal;
  /** How an encode reaches 8-bit SDR BT.709. */
  readonly encode: string;
  /** Why this is the right answer. */
  readonly why: string;
}

const SDR = { codec: "hevc", dynamicRange: "sdr" } as const;

/**
 * What a profile 8 stream whose first picture carries no RPU is: its base layer alone, so its
 * record says nothing a player can apply.
 */
const NO_RPU =
  "without an RPU on its first picture it is that base layer's own kind, copied without its record and never played as stored";

/** What keeps an SDR source's own colour on Quick Sync's path, whose scale would convert it. */
const QSV_KEEPS =
  "Quick Sync's scale is told to output the source's colour, which it would otherwise convert under the source's tags";

/**
 * How HDR reaches SDR: libplacebo's BT.2390 on Quick Sync's and VA-API's paths where Vulkan is
 * proven, the reference the table is judged against; else the GPU's own tone map, which renders
 * shadows and mid-tones darker; zscale and Hable on the CPU.
 */
const GPU_TONE_MAP =
  "mapped to SDR BT.709 by libplacebo (BT.2390) on Quick Sync's or VA-API's path where Vulkan is proven and it keeps up at the output's size, else by the GPU's own tone map (darker in the shadows and mid-tones), and by zscale with Hable on the CPU";

/** The table: one decision per kind of source. */
export const COLOUR_DECISIONS: Readonly<Record<SourceKind, ColourDecision>> = {
  sdr: {
    about: "SDR BT.709 (or untagged), limited range",
    example: SDR,
    dolbyVisionCopy: "none",
    signal: "sdr",
    encode: "scaled and encoded; no colour conversion",
    why: "every client plays SDR; the chain is the one main runs, argument for argument",
  },
  "sdr-bt601": {
    about: "SDR BT.601 (smpte170m, bt470bg), as SD video is",
    example: SDR,
    dolbyVisionCopy: "none",
    signal: "sdr",
    encode: `scaled and encoded in its own matrix and primaries; ${QSV_KEEPS}`,
    why: "BT.601 is SD's own colour and every client reads its tags; converting would change nothing a viewer sees",
  },
  "sdr-bt2020": {
    about: "SDR with BT.2020 primaries or matrix",
    example: SDR,
    dolbyVisionCopy: "none",
    signal: "sdr",
    encode: `scaled and encoded in BT.2020; ${QSV_KEEPS}`,
    why: "its transfer is SDR's, so nothing is tone-mapped; the tags say how to show it",
  },
  "sdr-full-range": {
    about: "SDR in full range (pc, yuvj)",
    example: SDR,
    dolbyVisionCopy: "none",
    signal: "sdr",
    encode: `scaled and encoded in full range; ${QSV_KEEPS}`,
    why: "full range is legal in H.264, HEVC, and AV1, and players read the range flag",
  },
  hdr10: {
    about: "HDR10: PQ, BT.2020",
    example: { codec: "hevc", dynamicRange: "hdr10" },
    dolbyVisionCopy: "none",
    signal: "pq",
    encode: GPU_TONE_MAP,
    why: "a client that declares HDR10 plays it; any other needs SDR",
  },
  hdr10plus: {
    about: "HDR10+: HDR10 with SMPTE 2094-40 dynamic metadata",
    example: { codec: "hevc", dynamicRange: "hdr10" },
    dolbyVisionCopy: "none",
    signal: "pq",
    encode:
      "as HDR10, from its static metadata: its dynamic metadata is removed before libplacebo's, VA-API's, and the CPU's tone maps, and Quick Sync's fused scale and tone map hand the driver only the static metadata, so no path reads it; none is kept",
    why: "its base is ordinary HDR10, which every HDR10 player shows",
  },
  hlg: {
    about: "HLG: ARIB STD-B67, BT.2020",
    example: { codec: "hevc", dynamicRange: "hlg" },
    dolbyVisionCopy: "none",
    signal: "hlg",
    encode: `${GPU_TONE_MAP}; VA-API's own needs mastering display metadata HLG has none of, so without libplacebo its chains map on the CPU`,
    why: "a client that declares HLG plays it; any other needs SDR",
  },
  "dolby-vision-5": {
    about:
      "Dolby Vision 5: IPT-PQ-c2, no compatible base layer, whatever its compatibility id says",
    example: {
      codec: "hevc",
      dynamicRange: "dolby-vision",
      dolbyVision: { profile: 5, level: 6, compatibility: 0 },
      dolbyVisionRpu: true,
      colour: {},
    },
    dolbyVisionCopy: "kept",
    signal: "dovi",
    encode:
      "reshaped by its RPU and mapped by libplacebo on Quick Sync's and VA-API's paths where Vulkan is proven, at any size, when its first picture carries an RPU; refused otherwise, on the CPU's, and elsewhere (dolby-vision-not-convertible)",
    why: "read as HDR10 its IPT samples come out green and purple, so no PQ tone map may take it, and without its RPU nothing says what they mean",
  },
  "dolby-vision-7": {
    about:
      "Dolby Vision 7: HDR10 base layer (compatibility id 6, the stream stating PQ) with an enhancement layer",
    example: {
      codec: "hevc",
      dynamicRange: "dolby-vision",
      dolbyVision: { profile: 7, level: 6, compatibility: 6 },
      dolbyVisionRpu: true,
      colour: { transfer: "smpte2084" },
    },
    dolbyVisionCopy: "dropped",
    signal: "pq",
    encode: "its HDR10 base layer tone-mapped as HDR10; the enhancement layer and RPU are not read",
    why: "players other than Blu-ray's do not apply profile 7 (AVFoundation fails to decode it with its record, so the original never plays as stored), and every HDR10 player shows its base layer",
  },
  "dolby-vision-8.1": {
    about: `Dolby Vision 8.1: HDR10 base layer (compatibility id 1, the stream stating PQ); ${NO_RPU}`,
    example: {
      codec: "hevc",
      dynamicRange: "dolby-vision",
      dolbyVision: { profile: 8, level: 6, compatibility: 1 },
      dolbyVisionRpu: true,
      colour: { transfer: "smpte2084" },
    },
    dolbyVisionCopy: "kept",
    signal: "pq",
    encode: "its HDR10 base layer tone-mapped as HDR10",
    why: "the base layer is ordinary HDR10, the picture a player without Dolby Vision shows",
  },
  "dolby-vision-8.2": {
    about: `Dolby Vision 8.2: SDR base layer (compatibility id 2, the stream stating an SDR transfer); ${NO_RPU}`,
    example: {
      codec: "hevc",
      dynamicRange: "dolby-vision",
      dolbyVision: { profile: 8, level: 6, compatibility: 2 },
      dolbyVisionRpu: true,
      colour: { transfer: "bt709" },
    },
    dolbyVisionCopy: "kept",
    signal: "sdr",
    encode: "its SDR base layer scaled and encoded; nothing is tone-mapped",
    why: "the base layer is SDR, which every client plays",
  },
  "dolby-vision-8.4": {
    about: `Dolby Vision 8.4: HLG base layer (compatibility id 4, the stream stating HLG), as iPhones record; ${NO_RPU}`,
    example: {
      codec: "hevc",
      dynamicRange: "dolby-vision",
      dolbyVision: { profile: 8, level: 4, compatibility: 4 },
      dolbyVisionRpu: true,
      colour: { transfer: "arib-std-b67" },
    },
    dolbyVisionCopy: "kept",
    signal: "hlg",
    encode: "its HLG base layer tone-mapped as HLG",
    why: "the base layer is ordinary HLG, the picture a player without Dolby Vision shows",
  },
  "dolby-vision-other": {
    about:
      "Dolby Vision of another profile, a profile and compatibility id that disagree, a compatibility id whose transfer the stream contradicts or does not state, or another codec",
    example: { codec: "hevc", dynamicRange: "dolby-vision", dolbyVisionRpu: true, colour: {} },
    dolbyVisionCopy: "none",
    signal: "dovi",
    encode:
      "as Dolby Vision 5: libplacebo, which reads the RPU, unless the first picture is known to have none; then refused",
    why: "without a base layer the table names, only the RPU says what the samples mean, and no player is known to take the original",
  },
  "dolby-vision-no-record": {
    about:
      "Dolby Vision RPUs with no configuration record over pictures that state no transfer, as a plain copy (`-c copy` to MP4 or MPEG-TS) leaves profile 5's IPT-PQ-c2; over PQ or HLG pictures such a stream is HDR10 or HLG",
    example: { codec: "hevc", dynamicRange: "sdr", dolbyVisionRpu: true, colour: {} },
    dolbyVisionCopy: "none",
    signal: "dovi",
    encode:
      "libplacebo through the RPU where it is proven; elsewhere as SDR, as main encodes it, its colours wrong",
    why: "with no record nothing claims Dolby Vision, so it plays and copies as the SDR main reads it, which a player that applies the RPU (AVPlayer) shows right; only an encode through the RPU does better than main",
  },
  "dolby-vision-unread": {
    about:
      "Dolby Vision whose stored probe predates the colour description: no configuration record, colour, or RPU flag yet, until the next scan reads the file again",
    example: { codec: "hevc", dynamicRange: "dolby-vision" },
    dolbyVisionCopy: "dropped",
    signal: "pq",
    encode: `tone-mapped as PQ, as main maps it, told nothing more about the source: ${GPU_TONE_MAP}, so libplacebo where main ran Intel's own; profile 5's colours come out wrong, though not as main's do`,
    why: "until the file's new probe is stored, it plays, copies, and is mapped as main decided, only the tone map being this version's; a file whose new probe cannot be stored keeps these",
  },
};

/** The Dolby Vision 8 kinds, by what the shared check reads their base layer as. */
const PROFILE_8: ReadonlyMap<DynamicRange, SourceKind> = new Map([
  ["hdr10", "dolby-vision-8.1"],
  ["sdr", "dolby-vision-8.2"],
  ["hlg", "dolby-vision-8.4"],
]);

/** ffprobe's names for BT.601's primaries and matrix. */
const BT601: ReadonlySet<string> = new Set(["smpte170m", "bt470bg", "bt470m", "smpte240m"]);

/** ffprobe's names for BT.2020's primaries and matrices. */
const BT2020: ReadonlySet<string> = new Set(["bt2020", "bt2020nc", "bt2020c"]);

/** Whether `video` is in full range: its range says so, or its layout is a JPEG one. */
const fullRange = (video: VideoStream): boolean =>
  video.colour?.range === "full" || (video.pixelFormat ?? "").startsWith("yuvj");

/**
 * The kind of `video`'s colour, as the probe read it. A Dolby Vision record is believed only where
 * the stream's own transfer agrees with the base layer its compatibility id names
 * (`dolbyVisionBase`): 1 and 6 need PQ, 4 needs HLG, 2 needs a stated SDR transfer; any other
 * reading is `dolby-vision-other`. Profile 8 whose first picture has no RPU is its base layer's
 * own kind; one whose RPU is not known keeps its record. RPUs with no record are not Dolby Vision
 * (`dynamicRange` says the pictures' range), except over pictures that state no transfer, which
 * only the RPU explains (`dolby-vision-no-record`). A Dolby Vision stream whose probe predates the
 * colour description is `dolby-vision-unread`.
 */
export const kindOf = (video: VideoStream): SourceKind => {
  if (isRpuWithoutRecord(video)) return "dolby-vision-no-record";

  if (video.dynamicRange !== "dolby-vision") return kindIn(video, video.dynamicRange);

  if (video.colour === undefined) return "dolby-vision-unread";
  const profile = video.dolbyVision?.profile;

  if (profile === 5 && canonicalCodec(video.codec) === "hevc") return "dolby-vision-5";
  const base = dolbyVisionBase(video);

  if (base === undefined) return "dolby-vision-other";

  if (profile === 7) return "dolby-vision-7";

  if (video.dolbyVisionRpu === false) return kindIn(video, base);

  return PROFILE_8.get(base) ?? "dolby-vision-other";
};

/**
 * Whether `video` carries RPUs and no configuration record over pictures that state no transfer:
 * read by its transfer as SDR, though only its RPU says what its samples are.
 */
const isRpuWithoutRecord = (video: VideoStream): boolean =>
  video.dynamicRange === "sdr" &&
  video.dolbyVision === undefined &&
  video.dolbyVisionRpu === true &&
  video.colour !== undefined &&
  video.colour.transfer === undefined;

/** The kind of `video`'s colour when its pictures are `range`, HDR10, HLG, or SDR. */
const kindIn = (video: VideoStream, range: BaseRange): SourceKind => {
  if (range === "hdr10") return video.hdr10Plus === true ? "hdr10plus" : "hdr10";

  if (range === "hlg") return "hlg";

  if (fullRange(video)) return "sdr-full-range";
  const tags = [video.colour?.primaries, video.colour?.matrix];

  if (tags.some((tag) => tag !== undefined && BT2020.has(tag))) return "sdr-bt2020";

  return tags.some((tag) => tag !== undefined && BT601.has(tag)) ? "sdr-bt601" : "sdr";
};

/** The decision for `video`'s kind of colour. */
const decisionOf = (video: VideoStream): ColourDecision => COLOUR_DECISIONS[kindOf(video)];

/**
 * Whether an encode can show `video` right: every kind but Dolby Vision that only its RPU explains
 * (`dovi`: profile 5 and the kinds the table does not name) whose first picture is known to carry
 * none; an RPU not known counts as present.
 */
export const convertible = (video: VideoStream): boolean =>
  decisionOf(video).signal !== "dovi" || video.dolbyVisionRpu !== false;

/**
 * The HDR an encode keeps of `video`, for a client that plays HEVC Main 10 in it on a screen that
 * shows it: its kind's (`keptRangeOf`), and none for a probe that predates the colour description,
 * whatever its kind, whose decisions stay the ones made before this version until the file's new
 * probe is stored. A kept stream is the base layer alone, with no Dolby Vision or HDR10+ metadata.
 */
export const keptRange = (video: VideoStream): HdrRange | undefined =>
  video.colour === undefined ? undefined : keptRangeOf(kindOf(video));

/**
 * The HDR an encode keeps of a source of `kind` whose colour was read: HDR10 from PQ, which HDR10,
 * HDR10+ (its static base), and the base layers of Dolby Vision 7 and 8.1 are; HLG from HLG, as HLG
 * and Dolby Vision 8.4's base layer are; none for SDR, for Dolby Vision's IPT, which only its RPU
 * makes a picture of, and for `dolby-vision-unread`, whose colour is not read.
 */
const keptRangeOf = (kind: SourceKind): HdrRange | undefined =>
  kind === "dolby-vision-unread" ? undefined : KEPT_RANGES[COLOUR_DECISIONS[kind].signal];

const KEPT_RANGES: Readonly<Record<Signal, HdrRange | undefined>> = {
  sdr: undefined,
  pq: "hdr10",
  hlg: "hlg",
  dovi: undefined,
};

/** The colour `video`'s decoded frames are in, as rows read it. */
export const sourceColour = (video: VideoStream): Colour => ({
  signal: decisionOf(video).signal,
  transfer: video.colour?.transfer,
  primaries: video.colour?.primaries,
  matrix: video.colour?.matrix,
  range: fullRange(video) ? "full" : "limited",
  // A probe without colour (probe revision 2's) says nothing of mastering: chains take it as
  // present, as revision 2's decisions do.
  mastering:
    video.colour === undefined || video.colour.mastering !== undefined ? "present" : "absent",
});

/**
 * The colour `video` is encoded in where no libplacebo reads its RPU: for `dolby-vision-no-record`,
 * the SDR main reads it as; none for any other kind, whose colour has no second reading.
 */
export const colourWithoutRpu = (video: VideoStream): Colour | undefined =>
  kindOf(video) === "dolby-vision-no-record"
    ? { ...sourceColour(video), signal: "sdr" }
    : undefined;

/** One line of the printed table. */
export interface TableLine {
  readonly kind: SourceKind;
  readonly about: string;
  /** The dynamic ranges a client may declare, any one of which lets it play the original file. */
  readonly directPlayTo: string;
  /** The dynamic ranges a client may declare, any one of which lets it receive a copy (remux). */
  readonly copiedTo: string;
  readonly dolbyVisionCopy: ColourDecision["dolbyVisionCopy"];
  readonly signal: Signal;
  /** The HDR an encode keeps for a client whose screen shows it, or `none`. */
  readonly keeps: HdrRange | "none";
  readonly encode: string;
  readonly why: string;
}

/** The table as lines, in its order, with each kind's direct-play and copy rules from the shared check. */
export const tableLines = (): ReadonlyArray<TableLine> =>
  SOURCE_KINDS.map((kind) => {
    const decision = COLOUR_DECISIONS[kind];

    return {
      kind,
      about: decision.about,
      directPlayTo: playableAs(decision.example, "stored").join(" or "),
      copiedTo: playableAs(decision.example, "copied").join(" or "),
      dolbyVisionCopy: decision.dolbyVisionCopy,
      signal: decision.signal,
      keeps: keptRangeOf(kind) ?? "none",
      encode: decision.encode,
      why: decision.why,
    };
  });
