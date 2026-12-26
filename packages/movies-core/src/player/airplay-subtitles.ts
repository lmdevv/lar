import type { SubtitleTrack, VideoPlayer, VideoPlayerEvents } from "expo-video";

/** The selected rendition belongs to this generation, alongside its ticket and video. */
export const nativeSubtitleUrl = (url: string, id: string, delayMs: number): string => {
  const delay = delayMs === 0 ? "" : `&subtitleDelayMs=${String(delayMs)}`;

  return `${url}${url.includes("?") ? "&" : "?"}subtitle=${encodeURIComponent(id)}${delay}`;
};

type SelectionEvents = Pick<
  VideoPlayerEvents,
  "sourceLoad" | "subtitleTrackChange" | "statusChange"
>;

interface SubtitlePlayer extends Pick<VideoPlayer, "subtitleTrack"> {
  addListener<Name extends keyof SelectionEvents>(
    event: Name,
    listener: SelectionEvents[Name],
  ): { remove(): void };
}

// Discovery and selection are asynchronous in AVFoundation. Allow time for either after
// playback is ready without charging a slow video startup against the subtitle track.
const CONFIRM_MS = 5_000;

/**
 * Turns off the text tracks a file or stream brings along whenever AVPlayer has one on, for a
 * player whose app draws the subtitles itself. Returns the function that stops it.
 */
export const refuseNativeSubtitles = (video: SubtitlePlayer): (() => void) => {
  const source = video.addListener("sourceLoad", () => {
    video.subtitleTrack = null;
  });

  const selection = video.addListener("subtitleTrackChange", ({ subtitleTrack }) => {
    if (subtitleTrack !== null) video.subtitleTrack = null;
  });

  return () => {
    source.remove();
    selection.remove();
  };
};

/**
 * Selects the single rendition in a Lar subtitle playlist. Expo identifies options by
 * localized label and locale, which can coincide for two tracks in the same language.
 * Acknowledgement means AVPlayer selected the track. A TV can still hide the captions.
 */
export const watchNativeSubtitle = (video: SubtitlePlayer, fallback: () => void): (() => void) => {
  let expected: SubtitleTrack | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const selected = (track: SubtitleTrack | null): boolean =>
    expected !== undefined &&
    track?.label === expected.label &&
    track.language === expected.language;

  const fail = () => {
    stop();
    fallback();
  };

  const check = () => {
    if (timer !== undefined) return;

    timer = setTimeout(() => {
      timer = undefined;

      if (!selected(video.subtitleTrack)) fail();
    }, CONFIRM_MS);
  };

  const ready = video.addListener("statusChange", ({ status }) => {
    if (status === "readyToPlay" && !selected(video.subtitleTrack)) check();
  });

  const selection = video.addListener("subtitleTrackChange", ({ subtitleTrack }) => {
    if (expected === undefined) return;

    if (selected(subtitleTrack)) {
      clearTimeout(timer);
      timer = undefined;
    } else check();
  });

  const source = video.addListener("sourceLoad", ({ availableSubtitleTracks }) => {
    const [track] = availableSubtitleTracks;

    if (track === undefined || availableSubtitleTracks.length !== 1) {
      fail();

      return;
    }

    expected = track;

    if (selected(video.subtitleTrack)) return;

    check();

    try {
      // Expo clears its selection on load. AVPlayer may already have picked the default
      // and only reports a change if we deselect it first.
      video.subtitleTrack = null;
      video.subtitleTrack = track;
    } catch {
      fail();
    }
  });

  const stop = () => {
    clearTimeout(timer);
    source.remove();
    selection.remove();
    ready.remove();
  };

  return stop;
};
