import type { SegmentJump, SegmentSkips } from "@lar-media/contracts/segment-skips";
import type { MediaSegment } from "@lar-media/contracts/segments";
import { useEffect, useState } from "react";

interface Player {
  readonly positionMs: () => number;
  readonly durationMs: number;
  readonly playing: boolean;
  readonly ended: boolean;
  readonly solo: boolean;
  readonly seek: (positionMs: number) => void;
  readonly play: () => void;
}

/** One return point per playback. A group seek never grants a personal Undo. */
export function useSegmentJump(skips: SegmentSkips, player: Player | null) {
  const [jump, setJump] = useState<SegmentJump | null>(null);

  useEffect(() => {
    if (jump === null) return undefined;

    const timer = setTimeout(() => setJump(null), Math.max(0, jump.expiresAt - Date.now()));

    return () => clearTimeout(timer);
  }, [jump]);

  const skip = (offer: MediaSegment | undefined) => {
    if (!offer || !player) return;

    const next = skips.jump(offer, {
      positionMs: player.positionMs(),
      durationMs: player.durationMs,
      playing: player.playing,
      now: Date.now(),
    });

    if (!next) return;

    if (player.solo) setJump(next);
    player.seek(next.targetMs);
  };

  const undo = () => {
    if (player?.solo !== true || !jump || Date.now() >= jump.expiresAt) return;

    setJump(null);
    player.seek(jump.fromMs);

    if (player.ended && jump.playing) player.play();
  };

  return { skip, undo, canUndo: jump !== null, clear: () => setJump(null) };
}
