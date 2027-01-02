/**
 * Which tracks, quality, and speed a video starts and carries forward with on Apple TV.
 */
import type { SubtitleTrack } from "@lar-media/contracts/media-playback";
import type { AudioStream } from "@lar-media/movies-core/catalog";
import { preferredTracks } from "@lar-media/movies-core/player/preferred-tracks";
import type { QualityChoice } from "@lar-media/movies-core/player/quality";
import type { PlaybackPreferences } from "@lar-media/movies-core/preferences";

/** The audio and subtitles a video played with once subtitles were chosen. */
interface ChosenTracks {
  readonly audioStreamIndex: number | null;
  /** Null for subtitles that were off. */
  readonly subtitleId: string | null;
}

/** The tracks, quality, and speed a video played with, which its next session goes on with. */
export interface PlayedTracks {
  /** Null when no session has chosen subtitles yet. */
  readonly tracks: ChosenTracks | null;
  readonly quality: QualityChoice;
  readonly rate: number;
}

/** The choices an ended controller session held. */
export interface EndedSession {
  readonly audioStreamIndex: number | null;
  readonly subtitleId: string | null;
  readonly quality: QualityChoice;
  readonly rate: number;
}

/** The audio track to start with: the one played before, else the saved language's, else null. */
export const startingAudio = (
  preferences: PlaybackPreferences,
  audio: ReadonlyArray<AudioStream>,
  played: PlayedTracks | null,
): number | null =>
  audio.find((track) => track.index === played?.tracks?.audioStreamIndex)?.index ??
  preferredTracks(preferences, audio, []).audioStreamIndex;

/** The subtitles to start with: as they were before, else in the saved language, else off. */
export const startingSubtitle = (
  preferences: PlaybackPreferences,
  subtitles: ReadonlyArray<SubtitleTrack>,
  played: PlayedTracks | null,
): string | null => {
  const tracks = played?.tracks ?? null;

  if (tracks === null) return preferredTracks(preferences, [], subtitles).subtitleId;

  const before = tracks.subtitleId;

  return before === null || subtitles.some((track) => track.id === before)
    ? before
    : preferredTracks(preferences, [], subtitles).subtitleId;
};

/**
 * What the video's next session plays with after one that ended as `ended`. Quality and speed
 * always carry over; audio and subtitles update only when the ended session had chosen subtitles.
 */
export const playedAfter = (
  played: PlayedTracks | null,
  ended: EndedSession,
  subtitleChosen: boolean,
): PlayedTracks => ({
  tracks: subtitleChosen
    ? { audioStreamIndex: ended.audioStreamIndex, subtitleId: ended.subtitleId }
    : (played?.tracks ?? null),
  quality: ended.quality,
  rate: ended.rate,
});

/**
 * What a new episode starts with after an episode that ended as `played`: quality stays, speed
 * returns to 1×, and audio and subtitles return to saved preferences.
 */
export const forNextEpisode = (played: PlayedTracks | null): PlayedTracks | null =>
  played === null ? null : { tracks: null, quality: played.quality, rate: 1 };
