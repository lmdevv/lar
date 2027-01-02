/**
 * The text subtitles the app draws over the video: which track, and its cues from the media service.
 */
import type { Playback } from "@lar-media/sdk/effect";
import { useEffect, useState } from "react";

import type { PlayerSnapshot } from "./playback-controller";
import { parseWebVtt } from "./webvtt";
import type { Cue } from "./webvtt";

/**
 * The WebVTT URL of the subtitles the app draws; null when none are on, or when they are in the
 * picture or drawn by the TV an iPhone plays to.
 */
export const drawnSubtitleUrl = ({
  playback,
  subtitleId,
  subtitleDelivery,
}: Pick<PlayerSnapshot, "subtitleId" | "subtitleDelivery"> & {
  readonly playback: {
    readonly stream: Pick<Playback.Playback["stream"], "subtitles" | "burnedInSubtitle">;
  } | null;
}): string | null => {
  const stream = playback?.stream;

  if (stream === undefined || subtitleDelivery !== "overlay") return null;

  // A stream being replaced keeps the subtitles in its picture until the next one shows.
  if (stream.burnedInSubtitle !== undefined) return null;

  return stream.subtitles.find((track) => track.id === subtitleId)?.url ?? null;
};

/** The cues of the WebVTT file at `url`: none when the server refuses it or cannot be reached. */
export const loadCues = async (url: string, signal: AbortSignal): Promise<ReadonlyArray<Cue>> => {
  try {
    const response = await fetch(url, { signal });

    return response.ok ? parseWebVtt(await response.text()) : [];
  } catch {
    return [];
  }
};

/** The cues of the WebVTT file at `url`, once they load. */
export const useSubtitleCues = (url: string | null): ReadonlyArray<Cue> => {
  const [loaded, setLoaded] = useState<{
    readonly url: string;
    readonly cues: ReadonlyArray<Cue>;
  } | null>(null);

  useEffect(() => {
    if (url === null) return undefined;

    const controller = new AbortController();

    const load = async (): Promise<void> => {
      const cues = await loadCues(url, controller.signal);

      if (!controller.signal.aborted) setLoaded({ url, cues });
    };

    void load();

    return () => {
      controller.abort();
    };
  }, [url]);

  return loaded !== null && loaded.url === url ? loaded.cues : [];
};
