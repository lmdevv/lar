import { BITMAP_SUBTITLE_FORMATS, type SubtitleTrack } from "@lar-media/contracts/media-playback";
import type { AudioStream, MediaFile, MediaVersion } from "@/lib/catalog";
import { MediaLabels } from "@lar-media/sdk/effect";

const { channelLabel, codecLabel, hdrLabel, resolutionLabel } = MediaLabels;

const displayNames = new Intl.DisplayNames(["en"], { type: "language" });

/** The English name for a language tag, or null when missing, `und`, or unknown. */
export const knownLanguageName = (code: string | null): string | null => {
  if (code === null || code === "" || code === "und") return null;

  try {
    const name = displayNames.of(code);

    return name === undefined || name === code ? null : name;
  } catch {
    return null;
  }
};

/** An audio track as the track chooser lists it: `English 5.1`, or its title, or `Track 2`. */
export const audioTrackLabel = (
  track: Pick<AudioStream, "language" | "title" | "channels">,
  position: number,
): string => {
  const name = knownLanguageName(track.language) ?? track.title ?? `Track ${position + 1}`;

  return [name, channelLabel(track.channels)].filter((part) => part !== null).join(" ");
};

const pictureFormat = (kind: string, codec: string): string | null =>
  kind === "bitmap" || kind === "image" ? (BITMAP_SUBTITLE_FORMATS.get(codec) ?? "image") : null;

/**
 * A subtitle track as the chooser lists it: `English`, `English CC`, `English (Forced)`, and, for a
 * picture track that is drawn into the video, its format: `English (PGS)`, `English (Forced,
 * VobSub)`. `position` is the track's place in the whole list, for tracks with no name.
 */
export const subtitleTrackLabel = (
  track: Pick<
    SubtitleTrack,
    "language" | "title" | "hearingImpaired" | "forced" | "kind" | "codec"
  >,
  position: number,
): string => {
  const name =
    knownLanguageName(track.language ?? null) ?? track.title ?? `Subtitles ${position + 1}`;

  const base = track.hearingImpaired ? `${name} CC` : name;

  const flags = [track.forced ? "Forced" : null, pictureFormat(track.kind, track.codec)].filter(
    (flag) => flag !== null,
  );

  return flags.length === 0 ? base : `${base} (${flags.join(", ")})`;
};

const repeated = (labels: ReadonlyArray<string>, label: string): boolean =>
  labels.filter((each) => each === label).length > 1;

/**
 * Labels for a file's whole subtitle list, by position, so every surface names a track the same
 * way. Two tracks that would read the same get their titles (`English (PGS) · Commentary`), and
 * then their positions.
 */
export const subtitleTrackLabels = (
  tracks: ReadonlyArray<
    Pick<SubtitleTrack, "language" | "title" | "hearingImpaired" | "forced" | "kind" | "codec">
  >,
): ReadonlyArray<string> => {
  const plain = tracks.map(subtitleTrackLabel);

  const titled = plain.map((label, index) => {
    const title = tracks[index]?.title;

    return repeated(plain, label) && title !== undefined && !label.includes(title)
      ? `${label} · ${title}`
      : label;
  });

  return distinct(titled);
};

const distinct = (labels: ReadonlyArray<string>): ReadonlyArray<string> =>
  labels.some((label) => repeated(labels, label))
    ? distinct(
        labels.map((label, index) =>
          repeated(labels, label) ? `${label} · ${String(index + 1)}` : label,
        ),
      )
    : labels;

/** The main video stream as the badges read it. */
type BadgeVideo = Pick<MediaFile["probe"]["video"][number], "width" | "height" | "hdr" | "codec">;

/** The default audio track as the badges read it. */
type BadgeAudio = Pick<AudioStream, "codec" | "channels">;

const badgesOf = (
  video: BadgeVideo | undefined,
  audio: BadgeAudio | undefined,
  subtitled: boolean,
): ReadonlyArray<string> => {
  const badges = [
    video === undefined ? null : resolutionLabel(video.width, video.height),
    video === undefined ? null : hdrLabel(video.hdr),
    video === undefined ? null : codecLabel(video.codec),
    audio === undefined
      ? null
      : [codecLabel(audio.codec), channelLabel(audio.channels)]
          .filter((part) => part !== null)
          .join(" "),
    subtitled ? "CC" : null,
  ];

  return badges.filter((badge): badge is string => badge !== null && badge !== "");
};

/** The badges after a title's facts, in order: resolution, HDR, codec, audio, CC. */
export const fileBadges = (file: MediaFile): ReadonlyArray<string> =>
  badgesOf(
    file.probe.video[0],
    file.probe.audio.find((track) => track.default) ?? file.probe.audio[0],
    file.probe.subtitles.length > 0 || file.externalSubtitles.length > 0,
  );

/**
 * The badges of a version, as {@link fileBadges} reads them from its file: the version names the
 * same video and default audio. It does not say whether the file has subtitles, so it has no CC.
 */
export const versionBadges = (version: MediaVersion): ReadonlyArray<string> =>
  badgesOf(
    version.videoCodec === null || version.width === null || version.height === null
      ? undefined
      : {
          width: version.width,
          height: version.height,
          hdr: version.hdr,
          codec: version.videoCodec,
        },
    version.audioCodec === null || version.audioChannels === null
      ? undefined
      : { codec: version.audioCodec, channels: version.audioChannels },
    false,
  );

/** `English EAC3 5.1, Spanish · English CC, Español`: audio tracks, then subtitle languages. */
export const trackSummary = (file: MediaFile): string | null => {
  const audio = file.probe.audio.map((track) =>
    [
      knownLanguageName(track.language) ?? track.title,
      codecLabel(track.codec),
      channelLabel(track.channels),
    ]
      .filter((part) => part !== null && part !== "")
      .join(" "),
  );

  const subtitles = [
    ...file.probe.subtitles.map((track) => {
      const name = knownLanguageName(track.language) ?? track.title;
      const format = pictureFormat(track.kind, track.codec);

      return name === null || format === null ? name : `${name} (${format})`;
    }),
    ...file.externalSubtitles.map((track) => knownLanguageName(track.language)),
  ].filter((name): name is string => name !== null && name !== "");

  const parts = [audio.join(", "), [...new Set(subtitles)].join(", ")].filter(
    (part) => part !== "",
  );

  return parts.length === 0 ? null : parts.join(" · ");
};
