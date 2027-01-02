/** A skip or scrub on the native controls, in the player's own time. */
export interface ViewerSeek {
  readonly fromSeconds: number;
  readonly positionSeconds: number;
}

/** The longest move that is a press of Left or Right, which skips ten seconds, not a scrub. */
const SKIP_SECONDS = 15;

/**
 * Where a skip or scrub leads, in milliseconds. While the player heads for `headingMs`, its own
 * clock still shows the old position or zero, so a skip counts from where it is heading. A scrub
 * names the position the viewer picked on the bar.
 */
export const viewerSeekMs = (seek: ViewerSeek, headingMs: number | null): number => {
  const movedSeconds = seek.positionSeconds - seek.fromSeconds;

  return headingMs === null || Math.abs(movedSeconds) > SKIP_SECONDS
    ? seek.positionSeconds * 1000
    : Math.max(0, headingMs + movedSeconds * 1000);
};
