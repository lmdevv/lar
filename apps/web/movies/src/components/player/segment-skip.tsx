import { SegmentSkips, skipOffer } from "@lar-media/contracts/segment-skips";
import { useSegmentJump } from "@lar-media/sdk/react/segment-jump";
import { segmentLabel } from "@lar-media/contracts/segments";
import type { MediaSegment, SkippableSegment, SkipSettings } from "@lar-media/contracts/segments";
import { Button } from "@lar-media/ui/components/button";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import { useLiveValue } from "@lar-media/ui/lib/live-value";
import type { LiveValue } from "@lar-media/ui/lib/live-value";
import { cn } from "@lar-media/ui/lib/utils";
import { SkipForwardIcon, Undo2Icon } from "lucide-react";
import { useEffect, useState } from "react";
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
  paused,
  ended,
  seekTo,
  play,
  onSkip,
  onUndo,
  layout,
  container,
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
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seekTo: (seconds: number) => void;
  readonly play: () => void;
  /** Called only when the viewer presses Skip, never on automatic skips. */
  readonly onSkip?: (
    segment: SkippableSegment["kind"],
    toSeconds: number,
    fromSeconds: number,
  ) => void;
  /** Called when the viewer presses Undo after a skip. */
  readonly onUndo?: (toSeconds: number, fromSeconds: number) => void;
  readonly layout: PlayerLayout;
  readonly container?: HTMLElement | null;
  readonly portraitSession: boolean;
}) {
  const [skips] = useState(() => new SegmentSkips());
  const { solo } = context;

  useEffect(() => {
    const observe = () => skips.observe(segments, position.get() * 1000);

    observe();

    return position.subscribe(observe);
  }, [position, skips, segments]);

  const offer = useLiveValue(position, (seconds) =>
    skipOffer(segments, seconds * 1000, enabled && !ended),
  );

  const {
    skip,
    undo,
    canUndo: undoing,
  } = useSegmentJump(
    skips,
    enabled
      ? {
          positionMs: () => position.get() * 1000,
          durationMs: duration * 1000,
          playing: !paused,
          ended,
          solo,
          seek: (ms) => seekTo(ms / 1000),
          play,
        }
      : null,
  );

  useEffect(() => {
    if (offer && !undoing && !paused && skips.allowsAutomatic(offer, settings, context))
      skip(offer);
  }, [offer, undoing, settings, paused, context, skips, skip]);

  if (!enabled || (!undoing && !offer)) return null;

  const label = undoing || !offer ? "Undo" : segmentLabel(offer);

  return (
    <KeyHint
      key={undoing ? "undo" : offer?.startMs}
      hotkey={HOTKEYS[undoing ? "player.undo-skip" : "player.skip-or-sleep"].defaultHotkey}
      label={label}
      container={container}
      disabled={layout !== "desktop"}
      className="dark"
    >
      <Button
        ref={undoing ? undoRef : skipRef}
        variant="raised"
        size="md"
        onClick={
          undoing
            ? () => {
                const fromSeconds = position.get();
                const undone = undo();

                if (undone !== null) onUndo?.(undone.fromMs / 1000, fromSeconds);
              }
            : () => {
                if (offer === undefined) return;
                const jumped = skip(offer);

                if (jumped !== null) {
                  onSkip?.(offer.kind, jumped.targetMs / 1000, jumped.fromMs / 1000);
                }
              }
        }
        className={cn(
          "on-media absolute border-text/15 bg-dark-surface-raised/90 shadow-overlay backdrop-blur-md hover:border-text/30 hover:bg-dark-surface-raised",
          layout === "desktop" && "right-10 bottom-36",
          layout !== "desktop" && "rounded-pill px-4 text-label/label",
          layout === "phone-landscape" && "right-14 bottom-25",
          layout === "phone-portrait" &&
            (portraitSession ? "right-3 bottom-14" : "right-4 bottom-28"),
          !undoing &&
            "opacity-80 transition-opacity delay-[4s] duration-500 hover:opacity-100 hover:delay-0 focus-visible:opacity-100 focus-visible:delay-0 starting:opacity-100",
        )}
      >
        {label}
        {undoing ? <Undo2Icon aria-hidden /> : <SkipForwardIcon aria-hidden />}
      </Button>
    </KeyHint>
  );
}
