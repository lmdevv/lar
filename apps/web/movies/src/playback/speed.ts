import type { TrackOption } from "@lar-media/ui/components/track-popover";

/** Supported playback speed multipliers (`0.5×–2×`), matching Movies iOS. */
export const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/** One supported playback speed multiplier. */
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

/** Normal playback speed (`1×`). */
export const NORMAL_SPEED: PlaybackSpeed = 1;

const MIN_PLAYBACK_SPEED: PlaybackSpeed = 0.5;

const MAX_PLAYBACK_SPEED: PlaybackSpeed = 2;

/** Clamps `rate` into `[0.5, 2]`, falling back to `1` for non-finite values. */
export const clampPlaybackSpeed = (rate: number): number => {
  if (!Number.isFinite(rate)) return NORMAL_SPEED;

  return Math.min(MAX_PLAYBACK_SPEED, Math.max(MIN_PLAYBACK_SPEED, rate));
};

/** Parses a string option id (such as `"1.25"`) into a supported speed, or undefined. */
export const parsePlaybackSpeed = (value: string): PlaybackSpeed | undefined =>
  PLAYBACK_SPEEDS.find((speed) => String(speed) === value);

/** Formats a playback speed multiplier for display, such as `1×` or `1.25×`. */
export const formatSpeed = (rate: number): string => `${String(rate)}×`;

/** The playback speed button's accessible name, naming the active speed when not normal. */
export const speedButtonLabel = (rate: number): string =>
  rate === NORMAL_SPEED ? "Playback speed" : `Playback speed, ${formatSpeed(rate)}`;

/** Speed choices for the player speed menu and command menu. */
export const SPEED_OPTIONS: ReadonlyArray<TrackOption> = PLAYBACK_SPEEDS.map((speed) => ({
  id: String(speed),
  label: formatSpeed(speed),
}));
