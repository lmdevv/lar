import type { PictureFile } from "@lar-media/photos-core/tile";
import { requireNativeModule, useEventListener } from "expo";
import type { NativeModule } from "expo";
import { useVideoPlayer } from "expo-video";
import type { VideoPlayer } from "expo-video";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { keyOf } from "@/library/picture-source";
import { useFile } from "@/library/pictures";
import type { LoadedFile } from "@/library/pictures";

import { NO_RELOAD, afterChange, askedAgain, isUnsteady } from "./reloads";

/** Which film, and at which of its addresses: 0 is the first, and each next one counts up. */
interface Turn {
  readonly film: string;
  readonly turn: number;
}

interface FilmEvents extends Record<string, (event: Turn) => void> {
  /** The film can't go on at this address, and waits for the next one. */
  onLost: (event: Turn) => void;
  /** It goes on again. */
  onBack: (event: Turn) => void;
  /** It became another file, whose bytes can't go on after those of the first. It loads no more. */
  onChanged: (event: Turn) => void;
}

/** What loads the films (`FilmLoaderModule.swift`). */
declare class FilmLoader extends NativeModule<FilmEvents> {
  /** Opens the film at `address`, and answers the one to play it at, which says nothing of it. */
  open(address: string): string;
  /** Loads the rest of a film from `address`. */
  goOn(film: string, address: string, turn: number): void;
  /** Forgets a film that is not played any more. */
  close(film: string): void;
}

const loader = requireNativeModule<FilmLoader>("FilmLoader");

/** The film a player has. */
interface Loaded extends Turn {
  readonly key: string;
  /** Whether the player has it, and no more the film before it. */
  readonly isBegun: boolean;
}

/** A film as a screen plays it. */
interface PlayedFilm extends LoadedFile {
  readonly player: VideoPlayer;
  /** Whether what the player says is of this film, and not of the one before it. */
  readonly isBegun: () => boolean;
}

/**
 * Plays one file. When its pass ends or the connection does, the player plays what it has, and goes
 * on with the rest from the address the file has by then. One that became another file is loaded
 * anew, as `Reloads` says.
 *
 * @param setUp - Prepares the player, once.
 * @param begin - Starts it once the film is loaded, and again when that had to be done anew.
 */
export const useFilm = (
  file: PictureFile,
  setUp: (player: VideoPlayer) => void,
  begin: (player: VideoPlayer) => void,
): PlayedFilm => {
  const loading = useFile(file);
  const { address, attempt, onError } = loading;
  const key = keyOf(file);
  const [reloads, setReloads] = useState(NO_RELOAD);
  const isChanging = isUnsteady(reloads, key);
  const isOver = loading.isOver || isChanging;
  const player = useVideoPlayer(null, setUp);
  const loaded = useRef<Loaded | null>(null);

  const letGo = (): void => {
    if (loaded.current !== null) loader.close(loaded.current.film);

    loaded.current = null;
  };

  /** The player is done with its film, so the next try loads it from the start. */
  const giveUp = (): void => {
    letGo();
    onError();
  };

  const isBegun = (): boolean => loaded.current?.isBegun === true;

  /** Whether what the loader says is of the address the film has now. */
  const isNow = ({ film, turn }: Turn): boolean =>
    film === loaded.current?.film && turn === loaded.current.turn;

  const load = useEffectEvent(async () => {
    if (address === null || isOver) return;

    const last = loaded.current;

    if (last?.key === key) {
      loaded.current = { ...last, turn: last.turn + 1 };
      loader.goOn(last.film, address, last.turn + 1);

      return;
    }

    letGo();

    const film = loader.open(address);
    const isStill = (): boolean => loaded.current?.film === film;

    loaded.current = { key, film, turn: 0, isBegun: false };

    try {
      await player.replaceAsync({ uri: film });
    } catch {
      if (isStill()) giveUp();

      return;
    }

    if (!isStill()) return;

    loaded.current = { ...loaded.current, isBegun: true };

    // What it said before this was not heard.
    if (player.status === "error") giveUp();
    else begin(player);
  });

  useEffect(() => void load(), [address, attempt, reloads.round]);

  const leave = useEffectEvent(letGo);

  useEffect(() => () => leave(), []);

  useEventListener(loader, "onLost", (event) => {
    if (isNow(event)) onError();
  });

  useEventListener(loader, "onBack", (event) => {
    if (isNow(event)) loading.retry();
  });

  useEventListener(loader, "onChanged", ({ film }) => {
    if (film !== loaded.current?.film) return;

    const next = afterChange(reloads, loaded.current.key);

    letGo();
    setReloads(next);

    // What it still has goes on until it is loaded anew, and else ends under the words.
    if (isUnsteady(next, key)) player.pause();
  });

  useEventListener(player, "statusChange", ({ status }) => {
    if (status === "error" && isBegun()) giveUp();
  });

  return {
    ...loading,
    isOver,
    isUnreadable: loading.isUnreadable && !isChanging,
    retry: () => {
      setReloads((now) => askedAgain(now, key));
      loading.retry();
    },
    player,
    isBegun,
  };
};
