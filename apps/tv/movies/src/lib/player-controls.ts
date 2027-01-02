/**
 * The app's own controls in the Apple TV system player's transport bar, in display order:
 * Subtitles, Audio track, Quality, Speed, Sleep timer, Next episode.
 */
import type { NegotiateResponse, SubtitleTrack } from "@lar-media/contracts/media-playback";
import { SLEEP_PRESET_MINUTES, SleepTimer, sleepTimerRuns } from "@lar-media/contracts/sleep-timer";
import type { SleepChoice } from "@lar-media/contracts/sleep-timer";
import type { AudioStream } from "@lar-media/movies-core/catalog";
import { QUALITY_OPTIONS } from "@lar-media/movies-core/player/quality";
import type { QualityChoice, QualityOption } from "@lar-media/movies-core/player/quality";
import { SPEEDS, speedLabel } from "@lar-media/movies-core/player/speed";
import { audioTrackLabels, subtitleTrackLabels } from "@lar-media/movies-core/player/tracks";
import { MediaLabels } from "@lar-media/sdk/effect";
import type { TransportMenu } from "expo-video";

/** One control in the system player's bar together with the effect of picking it. */
export interface PlayerControl {
  readonly menu: TransportMenu;
  readonly pick: (itemId: string | null) => void;
}

/** Everything needed to build the transport bar controls for what is playing now. */
export interface PlayerControlsInput {
  readonly audio: ReadonlyArray<AudioStream>;
  readonly audioStreamIndex: number | null;
  readonly subtitles: ReadonlyArray<SubtitleTrack>;
  readonly subtitleId: string | null;
  readonly quality: QualityChoice;
  /** The negotiated stream, whose answer on Auto says what Auto chose. */
  readonly stream: Pick<NegotiateResponse, "video" | "connection"> | null;
  readonly rate: number;
  readonly sleepTimer: SleepTimer;
  readonly sleepChoice: SleepChoice | null;
  /** The item key for "End of this episode"; null for films and extras. */
  readonly episodeSleepKey: string | null;
  readonly onSubtitle: (id: string | null) => void;
  readonly onAudio: (streamIndex: number) => void;
  readonly onQuality: (quality: QualityChoice) => void;
  readonly onRate: (rate: number) => void;
  readonly onSleep: (choice: SleepChoice) => void;
  readonly onCancelSleep: () => void;
  /** Jumps to the next available episode; null for films, extras, and last episodes. */
  readonly onNextEpisode: (() => void) | null;
  /** Formats a stop instant as local clock time, e.g. `11:42 PM`. */
  readonly formatStopTime?: (epochMs: number) => string;
}

/** The item id that turns subtitles off. No track has an empty id. */
const SUBTITLES_OFF = "";

const SLEEP_OFF = "off";

const SLEEP_ITEM_END = "itemEnd";

const defaultFormatStopTime = (epochMs: number): string =>
  new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
    new Date(epochMs),
  );

const qualityOptionTitle = (
  option: QualityOption,
  selected: QualityChoice,
  stream: Pick<NegotiateResponse, "video" | "connection"> | null,
): string => {
  if (option.id === "auto") {
    return selected === "auto" ? MediaLabels.autoQualityLabel(stream) : option.label;
  }

  return option.rate === null ? option.label : `${option.label} · ${option.rate}`;
};

const sleepPresetLabel = (minutes: number): string => {
  if (minutes < 60) return `${String(minutes)} minutes`;

  return minutes === 60 ? "1 hour" : `${String(minutes / 60)} hours`;
};

const sleepMenuTitle = (
  timer: SleepTimer,
  choice: SleepChoice | null,
  formatStopTime: (epochMs: number) => string,
): string =>
  SleepTimer.$match(timer, {
    Off: () => "Sleep timer",
    ItemEnd: () => "Sleep timer",
    Slept: () => "Sleep timer",
    Counting: ({ endsAt }) => `Sleep timer, stops at ${formatStopTime(endsAt)}`,
    Fading: ({ pausesAt }) =>
      choice?.kind === "after"
        ? `Sleep timer, stops at ${formatStopTime(pausesAt)}`
        : "Sleep timer",
  });

/**
 * Builds the ordered list of controls for the system player's bar. Nothing in the returned menus
 * changes on a playback or sleep-timer tick, so open native menus stay open.
 */
export const playerControls = ({
  audio,
  audioStreamIndex,
  subtitles,
  subtitleId,
  quality,
  stream,
  rate,
  sleepTimer,
  sleepChoice,
  episodeSleepKey,
  onSubtitle,
  onAudio,
  onQuality,
  onRate,
  onSleep,
  onCancelSleep,
  onNextEpisode,
  formatStopTime = defaultFormatStopTime,
}: PlayerControlsInput): ReadonlyArray<PlayerControl> => {
  const controls: Array<PlayerControl> = [];

  if (subtitles.length > 0) {
    const subtitleLabels = subtitleTrackLabels(subtitles);

    controls.push({
      menu: {
        id: "subtitles",
        title: "Subtitles",
        icon: "captions.bubble",
        items: [
          { id: SUBTITLES_OFF, title: "Off", selected: subtitleId === null },
          ...subtitles.map((track, position) => ({
            id: track.id,
            title: subtitleLabels[position] ?? "",
            selected: track.id === subtitleId,
          })),
        ],
      },
      pick: (itemId) => {
        if (itemId === null) return;
        onSubtitle(itemId === SUBTITLES_OFF ? null : itemId);
      },
    });
  }

  if (audio.length > 1) {
    const audioLabels = audioTrackLabels(audio);

    controls.push({
      menu: {
        id: "audio",
        title: "Audio track",
        // The system player has an Audio button of its own, with a waveform.
        icon: "person.wave.2",
        items: audio.map((track, position) => ({
          id: String(track.index),
          title: audioLabels[position] ?? "",
          selected: track.index === audioStreamIndex,
        })),
      },
      pick: (itemId) => {
        const track = audio.find((candidate) => String(candidate.index) === itemId);

        if (track === undefined) return;
        onAudio(track.index);
      },
    });
  }

  controls.push({
    menu: {
      id: "quality",
      title: "Quality",
      icon: "dial.medium",
      items: QUALITY_OPTIONS.map((option) => ({
        id: option.id,
        title: qualityOptionTitle(option, quality, stream),
        selected: option.id === quality,
      })),
    },
    pick: (itemId) => {
      const option = QUALITY_OPTIONS.find((candidate) => candidate.id === itemId);

      if (option === undefined) return;
      onQuality(option.id);
    },
  });

  controls.push({
    menu: {
      id: "speed",
      title: "Speed",
      icon: "speedometer",
      items: SPEEDS.map((speed) => ({
        id: String(speed),
        title: speedLabel(speed),
        selected: speed === rate,
      })),
    },
    pick: (itemId) => {
      const speed = SPEEDS.find((candidate) => String(candidate) === itemId);

      if (speed === undefined) return;
      onRate(speed);
    },
  });

  controls.push({
    menu: {
      id: "sleepTimer",
      title: sleepMenuTitle(sleepTimer, sleepChoice, formatStopTime),
      icon: sleepTimerRuns(sleepTimer) ? "moon.fill" : "moon",
      items: [
        { id: SLEEP_OFF, title: "Off", selected: sleepChoice === null },
        ...SLEEP_PRESET_MINUTES.map((minutes) => ({
          id: String(minutes),
          title: sleepPresetLabel(minutes),
          selected: sleepChoice?.kind === "after" && sleepChoice.minutes === minutes,
        })),
        ...(episodeSleepKey === null
          ? []
          : [
              {
                id: SLEEP_ITEM_END,
                title: "End of this episode",
                selected:
                  sleepChoice?.kind === "itemEnd" && sleepChoice.itemKey === episodeSleepKey,
              },
            ]),
      ],
    },
    pick: (itemId) => {
      if (itemId === SLEEP_OFF) {
        onCancelSleep();

        return;
      }

      if (itemId === SLEEP_ITEM_END && episodeSleepKey !== null) {
        onSleep({ kind: "itemEnd", itemKey: episodeSleepKey });

        return;
      }

      const minutes = SLEEP_PRESET_MINUTES.find((preset) => String(preset) === itemId);

      if (minutes === undefined) return;
      onSleep({ kind: "after", minutes });
    },
  });

  if (onNextEpisode !== null) {
    controls.push({
      menu: {
        id: "nextEpisode",
        title: "Next episode",
        icon: "forward.end",
        items: [],
      },
      pick: onNextEpisode,
    });
  }

  return controls;
};
