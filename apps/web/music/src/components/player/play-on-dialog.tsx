import { usePlayer } from "@lar-media/player/react";

import { useUi } from "@/components/shell/ui-state";
import { Dialog, DialogContent } from "@/components/ui/dialog";

import { DeviceList } from "./devices";

/**
 * While Now Playing is open it renders {@link PlayOnDialog} itself inside its dialog so outside
 * clicks don't dismiss Now Playing.
 */
export function ShellPlayOnDialog() {
  const { nowPlaying } = useUi();
  const player = usePlayer();

  return nowPlaying !== null && player.track !== null ? null : <PlayOnDialog />;
}

export function PlayOnDialog() {
  const { playOn, closePlayOn } = useUi();
  const player = usePlayer();
  const track = player.track;
  const description = track === null ? undefined : `${track.title} · ${track.artist}`;

  return (
    <Dialog open={playOn === "dialog"} onOpenChange={(open) => (open ? undefined : closePlayOn())}>
      <DialogContent title="Play on" description={description}>
        <DeviceList />
      </DialogContent>
    </Dialog>
  );
}
