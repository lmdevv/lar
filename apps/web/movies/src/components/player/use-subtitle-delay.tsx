import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import { Playback } from "@lar-media/sdk/effect";
import { SubtitleDelay } from "@lar-media/ui/components/subtitle-delay";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";

import { HOTKEYS } from "@/lib/hotkeys";
import type { PlaybackController } from "@/playback/playback-controller";
import {
  SUBTITLE_DELAY,
  formatSubtitleDelay,
  parseSubtitleDelay,
  subtitleTiming,
} from "@/playback/subtitle-timing";
import type { SubtitleTiming } from "@/playback/subtitle-timing";

const NOTICE_MS = 1_500;

export interface PlayerSubtitleDelay {
  /** Whether the delay applies to what shows now, or why not. */
  readonly timing: SubtitleTiming;
  readonly delayMs: number;
  readonly control: ReactElement;
  /**
   * A step from the keyboard or the command menu (`-1` earlier, `1` later, `0` back to none),
   * which shows the new delay, or why it cannot apply, in `notice`.
   */
  readonly stepWithNotice: (direction: -1 | 0 | 1) => void;
  /** For a moment after such a step: the delay, such as `+0.5 s`, or why there is none. */
  readonly notice: string | null;
}

const noticeFor = (delayMs: number | null, reason: string | null): string | null =>
  delayMs === null ? reason : `${formatSubtitleDelay(delayMs)} s`;

/**
 * The subtitle delay of `controller`'s playback.
 *
 * @param burnedIn - Burn-in is requested or active on the playing stream for the selected subtitle.
 * @param casting - A Chromecast plays the start.
 * @param otherScreen - AirPlay or the Remote Playback API plays the element elsewhere.
 * @param keycaps - Draw the G and H keycaps on the buttons; not on touch layouts.
 */
export const useSubtitleDelay = ({
  controller,
  stream,
  subtitleId,
  burnedIn,
  delayMs,
  casting,
  otherScreen,
  keycaps,
  tooltipContainer,
}: {
  readonly controller: PlaybackController | null;
  readonly stream: NegotiateResponse | null;
  readonly subtitleId: string | null;
  readonly burnedIn: boolean;
  readonly delayMs: number;
  readonly casting: boolean;
  readonly otherScreen: boolean;
  readonly keycaps: boolean;
  readonly tooltipContainer?: HTMLElement | null | undefined;
}): PlayerSubtitleDelay => {
  const track =
    subtitleId === null
      ? null
      : burnedIn || stream?.burnedInSubtitle === subtitleId
        ? "burnedIn"
        : (stream?.subtitles.find((candidate) => candidate.id === subtitleId) ?? "loading");

  const isBurnedIn =
    track === "burnedIn" ||
    (track !== null && track !== "loading" && Playback.needsSubtitleBurnIn(track));

  const timing = subtitleTiming({ track, casting, otherScreen });
  const adjustable = timing.adjustable;
  const reason = timing.adjustable ? null : timing.reason;
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  const step = useCallback(
    (direction: -1 | 0 | 1): number | null => {
      if (controller === null || !adjustable) return null;

      const current = controller.getSnapshot().subtitleDelayMs;
      const next = direction === 0 ? 0 : current + direction * SUBTITLE_DELAY.stepMs;

      return controller.setSubtitleDelay(next) ? controller.getSnapshot().subtitleDelayMs : null;
    },
    [controller, adjustable],
  );

  const stepWithNotice = useCallback(
    (direction: -1 | 0 | 1) => {
      const delay = step(direction);
      const said = noticeFor(delay, reason);

      if (said === null) return;
      setNotice(said);
      clearTimeout(noticeTimer.current);
      noticeTimer.current = setTimeout(() => setNotice(null), NOTICE_MS);
    },
    [step, reason],
  );

  const enter = useCallback(
    (text: string) => {
      const delay = parseSubtitleDelay(text);

      if (delay !== undefined && adjustable) controller?.setSubtitleDelay(delay);
    },
    [controller, adjustable],
  );

  const shownMs = adjustable ? delayMs : 0;

  const control = (
    <SubtitleDelay
      tooltipContainer={tooltipContainer}
      value={formatSubtitleDelay(shownMs)}
      unavailable={reason ?? undefined}
      hideReason={isBurnedIn}
      resettable={shownMs !== 0}
      earlierHotkey={keycaps ? HOTKEYS["player.subtitles-earlier"].defaultHotkey : undefined}
      laterHotkey={keycaps ? HOTKEYS["player.subtitles-later"].defaultHotkey : undefined}
      onEarlier={() => step(-1)}
      onLater={() => step(1)}
      onReset={() => step(0)}
      onEntry={enter}
    />
  );

  return { timing, delayMs: shownMs, control, stepWithNotice, notice };
};
