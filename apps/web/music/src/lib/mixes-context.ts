import { createContext, useContext } from "react";

import type { MixPlayer } from "./use-mix-player";

/** The signed-in app's one mix player, which `MixPlayerProvider` holds. */
export const MixesContext = createContext<MixPlayer | null>(null);

/** The app's mix player. Must be used inside a `MixPlayerProvider`. */
export const useMixes = (): MixPlayer => {
  const player = useContext(MixesContext);

  if (player === null) throw new Error("useMixes must be used inside MixPlayerProvider");

  return player;
};
