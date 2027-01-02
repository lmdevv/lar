interface Size {
  readonly width: number;
  readonly height: number;
}

/** What iPadOS's own buttons take of the top left corner of an app in a window. */
const TAKEN = 64;

const isSame = (one: number, other: number): boolean => Math.abs(one - other) < 1;

/**
 * How far a bar at the top starts from the left, so nothing of it is under the buttons of a window.
 * iOS moves its own bars aside by itself. An app that fills the screen has no such buttons.
 *
 * @param screen - In either direction.
 */
export const besideButtons = (app: Size, screen: Size): number =>
  isSame(Math.min(app.width, app.height), Math.min(screen.width, screen.height)) &&
  isSame(Math.max(app.width, app.height), Math.max(screen.width, screen.height))
    ? 0
    : TAKEN;
