import type { ViewName } from "@lar-media/photos-core/lists";
import type { Tile } from "@lar-media/photos-core/tile";
import { createContext, use, useSyncExternalStore } from "react";

import type { Rect } from "./flight";
import type { TopTaps } from "./status-bar";

/** Where a photo's square is on the screen. */
export interface Place {
  readonly square: Rect;
  /** The heights of the screen between which the grid is seen, with its bars over the rest. */
  readonly from: number;
  readonly to: number;
}

/** What the viewer asks of the grid under it. */
export interface PhotoGrid {
  /** Scrolls to a photo, unless all of it is in sight. */
  readonly reveal: (tile: Tile) => void;
  /** Where a photo's square is now; null while it is not in sight. */
  readonly placeOf: (tile: Tile) => Place | null;
}

/** A photo to open: which one, of which screen's list, and the grid it is pressed in. */
export interface Opening {
  readonly view: ViewName;
  readonly tile: Tile;
  readonly grid: PhotoGrid;
}

/** Whether a photo is open, also while it closes. */
export const IsPhotoOpenContext = createContext(false);

/** Whether the screens under the viewer go to their top at a tap on the status bar. */
export const TopTapsContext = createContext<TopTaps | null>(null);

export const OpenPhotoContext = createContext<((opening: Opening) => void) | null>(null);

/**
 * Opens a photo over the whole screen.
 *
 * @throws When used outside `ViewerProvider`, a programming error.
 */
export const useOpenPhoto = (): ((opening: Opening) => void) => {
  const open = use(OpenPhotoContext);

  if (open === null) throw new Error("useOpenPhoto must be used inside ViewerProvider");

  return open;
};

const useTaps = (): TopTaps => {
  const taps = use(TopTapsContext);

  if (taps === null) throw new Error("TopTapsContext must be used inside ViewerProvider");

  return taps;
};

/**
 * Whether a screen of photos goes to its top at a tap on the status bar: not under an open photo,
 * whose Back button iOS takes for the status bar where the two meet.
 *
 * @throws When used outside `ViewerProvider`, a programming error.
 */
export const useTopTaps = (): boolean => {
  const taps = useTaps();

  return useSyncExternalStore(taps.subscribe, taps.areHeard);
};

/**
 * Keeps the screen where it is for a moment, for a view of the app's in the bar to call as it is
 * pressed: iOS takes that for a tap on the bar, which goes to the top.
 *
 * @throws When used outside `ViewerProvider`, a programming error.
 */
export const usePauseTopTaps = (): (() => void) => useTaps().pause;
