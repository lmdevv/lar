import { usePlayer } from "@lar-media/player/react";
import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import { Dialog, DialogPopup, DialogPortal } from "@/components/ui/dialog";
import { useRef } from "react";

import { useUi } from "@/components/shell/ui-state";

import { NowPlayingContent } from "./now-playing-content";
import { PlayOnDialog } from "./play-on-dialog";
import { usePlayingLyrics } from "./playing-lyrics";

export function NowPlaying() {
  const { nowPlaying, setNowPlaying } = useUi();
  const player = usePlayer();
  const lyrics = usePlayingLyrics();
  const popup = useRef<HTMLDivElement>(null);
  const open = nowPlaying !== null && player.track !== null;

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : setNowPlaying(null))}>
      <DialogPortal>
        <DialogPopup
          {...keepsShortcutsProps}
          ref={popup}
          // The view takes focus, not its close button, whose tooltip would open on that focus and
          // take the first Escape.
          initialFocus={popup}
          aria-label="Now Playing"
          className="dark fixed inset-0 z-50 overflow-y-auto bg-dark-bg text-text outline-none data-closed:animate-out data-closed:fade-out-0 data-closed:slide-out-to-bottom-8 data-open:animate-in data-open:fade-in-0 data-open:slide-in-from-bottom-8"
        >
          {nowPlaying !== null && player.track !== null ? (
            <>
              <div className="h-full">
                <NowPlayingContent
                  track={player.track}
                  lyrics={lyrics}
                  view={nowPlaying}
                  onView={setNowPlaying}
                />
              </div>
              <PlayOnDialog />
            </>
          ) : null}
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}
