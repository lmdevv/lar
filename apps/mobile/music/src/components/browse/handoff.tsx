import { usePlatform } from "@lar-media/sdk/react";
import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";

import { createMusicHandoffs } from "@/lib/handoff";
import type { MusicHandoffs, PressedCards, PressedKind } from "@/lib/handoff";

const HandoffContext = createContext<MusicHandoffs | null>(null);

/**
 * Holds the cards pressed rows hand the album, artist, and playlist pages, for the platform client
 * above it. Place it below the SDK's `PlatformProvider`; a new client gets new handoffs.
 */
export function MusicHandoffProvider({ children }: { readonly children: ReactNode }) {
  const platform = usePlatform();

  const [handoffs, setHandoffs] = useState(() => ({
    platform,
    held: createMusicHandoffs(platform.music),
  }));

  let current = handoffs;

  if (handoffs.platform !== platform) {
    current = { platform, held: createMusicHandoffs(platform.music) };
    setHandoffs(current);
  }

  return <HandoffContext value={current.held}>{children}</HandoffContext>;
}

/** The handoff of pages of `kind`. */
export const useHandoff = <Kind extends PressedKind>(kind: Kind): MusicHandoffs[Kind] => {
  const handoffs = useContext(HandoffContext);

  if (handoffs === null) throw new Error("useHandoff must be used inside MusicHandoffProvider");

  return handoffs[kind];
};

/**
 * The card a press handed the page of `kind` for record `id`, read as the page mounts, or null when
 * the page opened without one, such as from a link. Key the page by `id`.
 */
export const useHandedCard = <Kind extends PressedKind>(
  kind: Kind,
  id: PressedCards[Kind]["id"],
): PressedCards[Kind] | null => {
  const handoff = useHandoff(kind);
  const [card] = useState(() => handoff.cardFor(id));

  return card;
};
