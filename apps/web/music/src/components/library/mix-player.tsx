import { useMemo } from "react";
import type { ReactNode } from "react";

import { MixesContext } from "@/lib/mixes-context";
import { useMixPlayer } from "@/lib/use-mix-player";

/**
 * Holds the one mix player of the signed-in app, above every screen and menu: while a mix's songs
 * load, a press on any mix does nothing, also after the menu or page the first press was in is gone.
 */
export function MixPlayerProvider({ children }: { readonly children: ReactNode }) {
  const { reading, playMix } = useMixPlayer();
  const player = useMemo(() => ({ reading, playMix }), [reading, playMix]);

  return <MixesContext value={player}>{children}</MixesContext>;
}
