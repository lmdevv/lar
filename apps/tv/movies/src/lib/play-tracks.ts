/**
 * Which audio and subtitles a film plays with on Apple TV, and the menus in the system player's bar
 * that change them.
 */
import type { SubtitleTrack } from "@lar-media/contracts/media-playback";
import type { AudioStream } from "@lar-media/movies-core/catalog";
import { preferredTracks } from "@lar-media/movies-core/player/preferred-tracks";
import { audioTrackLabels, subtitleTrackLabels } from "@lar-media/movies-core/player/tracks";
import type { PlaybackPreferences } from "@lar-media/movies-core/preferences";
import type { TransportMenu } from "expo-video";

/** The audio and subtitles a film played with, which its next session goes on with. */
export interface PlayedTracks {
  readonly audioStreamIndex: number | null;
  /** Null for subtitles that were off. */
  readonly subtitleId: string | null;
}

/** The audio track to start with: the one played before, else the saved language's, else null. */
export const startingAudio = (
  preferences: PlaybackPreferences,
  audio: ReadonlyArray<AudioStream>,
  played: PlayedTracks | null,
): number | null =>
  audio.find((track) => track.index === played?.audioStreamIndex)?.index ??
  preferredTracks(preferences, audio, []).audioStreamIndex;

/** The subtitles to start with: as they were before, else in the saved language, else off. */
export const startingSubtitle = (
  preferences: PlaybackPreferences,
  subtitles: ReadonlyArray<SubtitleTrack>,
  played: PlayedTracks | null,
): string | null => {
  const before = played?.subtitleId;

  return before === null || subtitles.some((track) => track.id === before)
    ? (before ?? null)
    : preferredTracks(preferences, [], subtitles).subtitleId;
};

/**
 * What the film's next session plays with, after one that ended as `ended`. A session that ended
 * before its subtitles were chosen says nothing, so what was `played` before it stands.
 */
export const playedAfter = (
  played: PlayedTracks | null,
  ended: PlayedTracks,
  subtitleChosen: boolean,
): PlayedTracks | null =>
  subtitleChosen
    ? { audioStreamIndex: ended.audioStreamIndex, subtitleId: ended.subtitleId }
    : played;

const SUBTITLES = "subtitles";

const AUDIO = "audio";

/** The item that turns subtitles off. No track has an empty id. */
const OFF = "";

/** What plays now, and the tracks it could play with. */
export interface TrackChoices extends PlayedTracks {
  readonly audio: ReadonlyArray<AudioStream>;
  readonly subtitles: ReadonlyArray<SubtitleTrack>;
}

/** The menus for what is playing: subtitles when it has any, audio when there is a choice. */
export const transportMenus = ({
  audio,
  audioStreamIndex,
  subtitles,
  subtitleId,
}: TrackChoices): ReadonlyArray<TransportMenu> => {
  const subtitleLabels = subtitleTrackLabels(subtitles);
  const audioLabels = audioTrackLabels(audio);
  const menus: Array<TransportMenu> = [];

  if (subtitles.length > 0) {
    menus.push({
      id: SUBTITLES,
      title: "Subtitles",
      icon: "captions.bubble",
      items: [
        { id: OFF, title: "Off", selected: subtitleId === null },
        ...subtitles.map((track, position) => ({
          id: track.id,
          title: subtitleLabels[position] ?? "",
          selected: track.id === subtitleId,
        })),
      ],
    });
  }

  if (audio.length > 1) {
    menus.push({
      id: AUDIO,
      title: "Audio track",
      // The system player has an Audio button of its own, with a waveform.
      icon: "person.wave.2",
      items: audio.map((track, position) => ({
        id: String(track.index),
        title: audioLabels[position] ?? "",
        selected: track.index === audioStreamIndex,
      })),
    });
  }

  return menus;
};

/** The controller calls a menu choice makes. */
export interface TrackSelection {
  readonly selectAudio: (streamIndex: number) => void;
  readonly selectSubtitle: (id: string | null) => void;
}

/** Plays with the item the viewer picked in one of `transportMenus`. */
export const pickTrack = (
  { menuId, itemId }: { readonly menuId: string; readonly itemId: string },
  player: TrackSelection,
): void => {
  if (menuId === SUBTITLES) player.selectSubtitle(itemId === OFF ? null : itemId);
  else if (menuId === AUDIO) player.selectAudio(Number(itemId));
};
