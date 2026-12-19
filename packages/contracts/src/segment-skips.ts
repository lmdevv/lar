import { activeSegment, shouldAutoSkip } from "./segments";
import type { MediaSegment, SkipSettings } from "./segments";

/** The skip button belongs to the person who can move the playhead. Up Next owns final credits. */
export const skipOffer = (
  segments: readonly MediaSegment[],
  positionMs: number,
  options: { readonly maySeek: boolean; readonly upNext: boolean },
): MediaSegment | undefined => {
  if (!options.maySeek) return undefined;

  const segment = activeSegment(segments, positionMs);

  return segment?.kind === "credits" && segment.final && options.upNext ? undefined : segment;
};

/** A seek and its return point, held while Undo is available. */
export interface SegmentJump {
  readonly targetMs: number;
  readonly fromMs: number;
  readonly playing: boolean;
  readonly expiresAt: number;
}

const UNDO_MS = 5_000;

// Allow a delayed position tick at high playback speed. A larger jump
// across the start is a seek or a resume, even if the button is visible.
const ENTRY_WINDOW_MS = 1500;

/** Remembers automatic jumps for one movie or episode across stream restarts. */
export class SegmentSkips {
  readonly #snoozed = new Set<number>();
  #previousMs: number | undefined;
  #enteredAt: number | undefined;

  /** Rewinding across a marker also suppresses its automatic jump when playback gets there. */
  observe(segments: readonly MediaSegment[], positionMs: number): void {
    const previous = this.#previousMs;

    this.#previousMs = positionMs;
    const active = activeSegment(segments, positionMs);

    if (active === undefined || positionMs - active.startMs > ENTRY_WINDOW_MS) {
      this.#enteredAt = undefined;
    } else if (previous === undefined ? active.startMs === 0 : previous < active.startMs) {
      this.#enteredAt =
        positionMs - (previous ?? 0) <= ENTRY_WINDOW_MS ? active.startMs : undefined;
    }

    if (previous === undefined || positionMs >= previous) return;

    for (const segment of segments) {
      if (positionMs < segment.endMs && previous >= segment.startMs) {
        this.#snoozed.add(segment.startMs);
      }
    }
  }

  /** Check the live playhead again at press time and leave a playable frame at the end of HLS. */
  jump(
    segment: MediaSegment,
    input: {
      readonly positionMs: number;
      readonly durationMs: number;
      readonly playing: boolean;
      readonly now: number;
    },
  ): SegmentJump | null {
    const targetMs = Math.min(segment.endMs, input.durationMs - 1_000);

    if (!(targetMs > input.positionMs) || activeSegment([segment], input.positionMs) === undefined)
      return null;

    this.#snoozed.add(segment.startMs);

    return {
      targetMs,
      fromMs: input.positionMs,
      playing: input.playing,
      expiresAt: input.now + UNDO_MS,
    };
  }

  /** A skipped or rewound segment stays manual until the next playback. */
  allowsAutomatic(
    segment: MediaSegment,
    settings: SkipSettings,
    context: {
      readonly solo: boolean;
      readonly continued: boolean;
      readonly episodeNumber: number | undefined;
      readonly recent: boolean;
    },
  ): boolean {
    if (!context.solo || this.#enteredAt !== segment.startMs || this.#snoozed.has(segment.startMs))
      return false;

    const binge = context.continued && (context.episodeNumber ?? 0) > 1;

    return shouldAutoSkip(segment, settings, { binge, recent: context.recent });
  }
}
