import { useCurrentTrack } from "@lar-media/player/react";
import type { PlayerStatus } from "@lar-media/player/react";
import { createContext, useContext } from "react";
import type { ReactNode } from "react";

import type { PlayOptions, PlaySource } from "@/lib/start-play";

import { usePlayTracks } from "./cards";

/** The song that plays, by its id, and what the player does with it. */
export interface PlayingSong {
  readonly trackId: string | null;
  readonly status: PlayerStatus;
}

/**
 * What plays the songs a screen lists, and which of them plays: the household's own player, or a
 * guest's player of the songs a link shares. Headers and song lists play through it, so the same
 * album page plays for both.
 */
export interface ListPlayer {
  /** Starts `source` at `options.index`, or shuffled, as `startPlay` does. Stable. */
  readonly play: (source: PlaySource, options?: PlayOptions) => Promise<void>;
  readonly playing: PlayingSong;
}

const PlayContext = createContext<ListPlayer["play"] | null>(null);

const PlayingContext = createContext<PlayingSong>({ trackId: null, status: "idle" });

/**
 * Plays the lists inside it through `play` and marks `playing` in them. The two travel in separate
 * contexts, so a header that only plays doesn't re-render on every play and pause.
 */
export function ListPlayerProvider({
  play,
  playing,
  children,
}: ListPlayer & { readonly children: ReactNode }) {
  return (
    <PlayContext value={play}>
      <PlayingContext value={playing}>{children}</PlayingContext>
    </PlayContext>
  );
}

/** The household's lists play on this browser's player (`PlayerProvider`), queue and all. */
export function HouseholdListPlayer({ children }: { readonly children: ReactNode }) {
  return (
    <ListPlayerProvider play={usePlayTracks()} playing={useCurrentTrack()}>
      {children}
    </ListPlayerProvider>
  );
}

/** Starts a list on this screen's player. Must be inside a `ListPlayerProvider`. */
export const useListPlay = (): ListPlayer["play"] => {
  const play = useContext(PlayContext);

  if (play === null) throw new Error("useListPlay must be used inside ListPlayerProvider");

  return play;
};

/** The song this screen's player plays. */
export const usePlayingSong = (): PlayingSong => useContext(PlayingContext);
