/** The way the date scrubber's thumb goes: where each month is along it, by where the view is. */
import { alongTrack, trackOf } from "@lar-media/photos-core/track";
import type { Track } from "@lar-media/photos-core/track";

import type { Grid } from "./grid";
import { lastTop } from "./view";
import type { View } from "./view";

/** A way with two ends at least, as a thumb needs to go anywhere. */
export interface Way {
  readonly track: Track;
  /** How far down the timeline each month starts that the view can begin with, and its end. */
  readonly tops: ReadonlyArray<number>;
  /** How far along the way each of these is, from 0 to 1. */
  readonly alongs: ReadonlyArray<number>;
}

/** How far the timeline scrolls from its newest photos. */
export const reachOf = (view: Pick<View, "grid" | "given">): number =>
  lastTop(view) + view.given.bar;

/** The way through a grid that scrolls this far; null when all of it is on the screen at once. */
export const wayThrough = (grid: Grid, reach: number): Way | null => {
  const starts = grid.blocks.map(({ top }) => top).filter((top) => top < reach);

  if (starts.length === 0) return null;

  const track = trackOf(grid, reach);

  return {
    track,
    tops: [...starts, reach],
    alongs: [...starts.map((top) => alongTrack(track, top)), 1],
  };
};
