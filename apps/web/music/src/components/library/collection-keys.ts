import { shortcutOptions, unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useHotkeys } from "@tanstack/react-hotkeys";

import { useNowPlayingOpen } from "@/components/shell/ui-state";
import { HOTKEYS } from "@/lib/hotkeys";

/**
 * Binds the play keys of an album, playlist, liked songs, artist, or genre page: Enter plays it
 * and Shift+Enter shuffles it, where it can. They follow the focus policy, so a focused button or
 * row keeps its own Enter, and they rest while Now Playing covers the page. The page's "…" menu
 * binds its own key.
 *
 * @param start - Plays the page's songs, shuffled or not; null while it has none to play.
 */
export const useCollectionKeys = (start: ((shuffle: boolean) => void) | null): void => {
  const covered = useNowPlayingOpen();
  const enabled = start !== null && !covered;

  useHotkeys(
    [
      {
        hotkey: HOTKEYS["collection.play"],
        callback: unlessYielding(() => start?.(false)),
        options: { enabled },
      },
      {
        hotkey: HOTKEYS["collection.shuffle"],
        callback: unlessYielding(() => start?.(true)),
        options: { enabled },
      },
    ],
    shortcutOptions,
  );
};
