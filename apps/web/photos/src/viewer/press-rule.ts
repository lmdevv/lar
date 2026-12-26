/** How long after a press another one can still be the second half of a double click. */
const DOUBLE_CLICK_MS = 500;

/** How far apart the two halves can be, in pixels. */
const DOUBLE_CLICK_REACH = 24;

/**
 * What a press is on: a control's name, with the photo it is about, or the element itself. Null for
 * one in the viewer while no photo is at rest there, which is on nothing.
 */
export type Aim = string | Element | null;

/** Where a press is made: a point on the screen, or the element a key or a screen reader is on. */
export type Place = { readonly x: number; readonly y: number } | { readonly element: object };

/** What makes a press: a pointer, or one of the keys that press what has the focus. */
export type By = "Enter" | "Space" | "pointer";

/** One end of a press. */
export interface PressEnd {
  readonly aim: Aim;
  readonly place: Place;
  /** In milliseconds. */
  readonly at: number;
}

const isNear = (one: Place, other: Place): boolean =>
  "x" in one && "x" in other
    ? Math.hypot(one.x - other.x, one.y - other.y) <= DOUBLE_CLICK_REACH
    : "element" in one && "element" in other && one.element === other.element;

/**
 * Decides which presses count. A press counts only when it ends on what it began on, however long it
 * took and whatever came in between. The two halves of a double click are one press in this: the
 * second does nothing when the first brought up something else to press.
 *
 * Only a press that counted has a second half, so someone who goes on pressing is never kept out.
 */
export const pressRule = () => {
  /** How the last pointer came down, until its click, and each key that is down. */
  const began = new Map<By, PressEnd>();
  /** What the last press that counted was on and where, and when it ended. */
  let last: PressEnd | null = null;

  return {
    down: (by: By, start: PressEnd): void => {
      began.set(by, start);
    },
    /** It is up, and clicks no more. */
    up: (by: By): void => {
      began.delete(by);
    },
    /**
     * Whether the press that ends in this click counts. One that nothing is down for, as a screen
     * reader's, is all in its end.
     */
    click: (by: By, end: PressEnd): boolean => {
      const start = began.get(by) ?? end;

      // A key that is held clicks again and again, all of it one press.
      if (by === "pointer") began.delete(by);

      if (start.aim === null || start.aim !== end.aim) return false;

      const isSecondHalf =
        last !== null && start.at - last.at < DOUBLE_CLICK_MS && isNear(start.place, last.place);

      if (isSecondHalf && last?.aim !== end.aim) return false;

      last = { ...end, place: start.place };

      return true;
    },
  };
};
