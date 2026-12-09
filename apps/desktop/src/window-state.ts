/** A rectangle on the desktop in screen points, such as a window's bounds or a display's work area. */
export interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** How the window last was: its bounds when not maximized, and whether it was maximized. */
export interface WindowState {
  readonly bounds: Bounds;
  readonly maximized: boolean;
}

/** The top strip of a window that holds its title bar. */
const TITLE_BAR_HEIGHT = 40;

/** How much of the title bar must lie on one display for a person to drag the window back. */
const GRAB_WIDTH = 100;

const GRAB_HEIGHT = 20;

const overlap = (start: number, length: number, otherStart: number, otherLength: number): number =>
  Math.min(start + length, otherStart + otherLength) - Math.max(start, otherStart);

/**
 * The saved bounds when the window's title bar would show on one of the current displays' work
 * areas, at least 100 by 20 points of it, so it can be dragged; null otherwise, as when the
 * display it was on is gone, and the window opens at its default size, centred.
 */
export const restoredBounds = (saved: Bounds, displays: ReadonlyArray<Bounds>): Bounds | null =>
  displays.some(
    (display) =>
      overlap(saved.x, saved.width, display.x, display.width) >= GRAB_WIDTH &&
      overlap(saved.y, Math.min(TITLE_BAR_HEIGHT, saved.height), display.y, display.height) >=
        GRAB_HEIGHT,
  )
    ? saved
    : null;
