import { lyricsAnswer } from "@lar-media/player/lyrics";
import type { LyricsAnswer } from "@lar-media/player/lyrics";
import { usePlayer } from "@lar-media/player/react";
import { createContext, useContext } from "react";
import type { ReactNode } from "react";

import { useMusic, useQueryState } from "@/lib/platform";

const PlayingLyricsContext = createContext<LyricsAnswer | null>(null);

/**
 * Follows `music.lyrics.get` for the song the player has loaded, here or on the device it controls,
 * whether or not Now Playing is open, so its lyrics button and the lyrics key agree on whether the
 * song has lyrics before either is used.
 */
export function PlayingLyricsProvider({ children }: { readonly children: ReactNode }) {
  const trackId = usePlayer().track?.id ?? null;

  const answer = lyricsAnswer(
    useQueryState(useMusic().lyrics.get, trackId === null ? "skip" : { trackId }),
  );

  return <PlayingLyricsContext value={answer}>{children}</PlayingLyricsContext>;
}

/**
 * The playing song's lyrics as `music.lyrics.get` answers them; `loading` with no song loaded.
 * Must be inside `PlayingLyricsProvider`.
 */
export const usePlayingLyrics = (): LyricsAnswer => {
  const answer = useContext(PlayingLyricsContext);

  if (answer === null)
    throw new Error("usePlayingLyrics must be used inside PlayingLyricsProvider");

  return answer;
};
