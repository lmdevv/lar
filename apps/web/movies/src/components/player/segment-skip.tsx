import { SegmentSkips, skipOffer } from "@lar-media/contracts/segment-skips";
import type { SegmentJump } from "@lar-media/contracts/segment-skips";
import { segmentLabel } from "@lar-media/contracts/segments";
import type { MediaSegment, SkipSettings } from "@lar-media/contracts/segments";
import { Button } from "@lar-media/ui/components/button";
import { ariaKeyShortcuts } from "@lar-media/ui/components/keys";
import { useLiveValue } from "@lar-media/ui/lib/live-value";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { cn } from "@lar-media/ui/lib/utils";
import { SkipForwardIcon, Undo2Icon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { Ref } from "react";

import { HOTKEYS } from "@/lib/hotkeys";

import type { PlayerLayout } from "./use-player-frame";

/**
 * One playback's Skip and Undo controls. Key by file and session so an undo never seeks another
 * version. Together permits a controller to skip, with no personal automation or Undo.
 */
export function SegmentSkip({
  segments,
  skipRef,
  undoRef,
  position,
  enabled,
  settings,
  context,
  duration,
  upNext,
  paused,
  ended,
  seekTo,
  play,
  layout,
  portraitSession,
}: {
  readonly segments: ReadonlyArray<MediaSegment>;
  readonly skipRef?: Ref<HTMLButtonElement>;
  readonly undoRef?: Ref<HTMLButtonElement>;
  readonly position: LiveValue<number>;
  readonly enabled: boolean;
  readonly settings: SkipSettings;
  readonly context: Parameters<SegmentSkips["allowsAutomatic"]>[2];
  readonly duration: number;
  readonly upNext: boolean;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seekTo: (seconds: number) => void;
  readonly play: () => void;
  readonly layout: PlayerLayout;
  readonly portraitSession: boolean;
}) {
  const [skipped, setSkipped] = useState<SegmentJump | null>(null);
  const [skips] = useState(() => new SegmentSkips());
  const { solo } = context;

  useEffect(() => {
    const observe = () => skips.observe(segments, position.get() * 1000);

    observe();

    return position.subscribe(observe);
  }, [position, skips, segments]);

  const offer = useLiveValue(position, (seconds) =>
    skipOffer(segments, seconds * 1000, { maySeek: enabled && !ended, upNext }),
  );

  const skip = useCallback(() => {
    if (offer === undefined || skipped !== null) return;

    const jump = skips.jump(offer, {
      positionMs: position.get() * 1000,
      durationMs: duration * 1000,
      playing: !paused,
      now: Date.now(),
    });

    if (jump === null) return;

    if (solo) setSkipped(jump);
    seekTo(jump.targetMs / 1000);
  }, [offer, skipped, position, paused, skips, solo, seekTo, duration]);

  useEffect(() => {
    if (skipped === null) return undefined;

    const timer = setTimeout(() => setSkipped(null), Math.max(0, skipped.expiresAt - Date.now()));

    return () => clearTimeout(timer);
  }, [skipped]);

  useEffect(() => {
    if (offer !== undefined && !paused && skips.allowsAutomatic(offer, settings, context)) {
      skip();
    }
  }, [offer, settings, paused, context, skips, skip]);

  const undo = useCallback(() => {
    if (!enabled || !solo || skipped === null || Date.now() >= skipped.expiresAt) return;

    setSkipped(null);
    seekTo(skipped.fromMs / 1000);

    if (ended && skipped.playing) play();
  }, [enabled, solo, skipped, seekTo, ended, play]);

  if (!enabled || (skipped === null && offer === undefined)) return null;

  const undoing = skipped !== null;

  const shortcut = ariaKeyShortcuts(
    HOTKEYS[undoing ? "player.undo-skip" : "player.skip-or-sleep"].defaultHotkey,
  );

  return (
    <Button
      ref={undoing ? undoRef : skipRef}
      key={undoing ? "undo" : offer?.startMs}
      variant="inverse"
      size={layout === "desktop" ? "md" : "sm"}
      aria-keyshortcuts={shortcut}
      onClick={undoing ? undo : skip}
      className={cn(
        "absolute shadow-overlay",
        layout === "desktop" && "right-10 bottom-36",
        layout === "phone-landscape" && "right-22 bottom-28",
        layout === "phone-portrait" &&
          (portraitSession ? "right-3 bottom-14" : "right-4 bottom-28"),
        !undoing &&
          "opacity-60 transition-opacity delay-[4s] duration-500 hover:opacity-100 hover:delay-0 focus-visible:opacity-100 focus-visible:delay-0 starting:opacity-100",
      )}
    >
      {undoing ? <Undo2Icon aria-hidden /> : <SkipForwardIcon aria-hidden />}
      {undoing || offer === undefined ? "Undo" : segmentLabel(offer)}
      {layout === "desktop" ? (
        <kbd
          aria-hidden
          className="rounded border border-current/40 px-1.5 font-mono text-caption/caption"
        >
          {shortcut}
        </kbd>
      ) : null}
    </Button>
  );
}
