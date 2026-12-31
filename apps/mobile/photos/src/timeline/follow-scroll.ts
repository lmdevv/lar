/**
 * Where the scroll view is, by the events it sends. An event is on its way while the timeline goes
 * on, so it can be of a place the view has left since: each one is read by what the scroll view
 * showed as it was sent.
 */
import type { Seen, View } from "./view";

/**
 * How much wider or narrower the scroll view's content is for each of two moves, in points. Larger
 * than what an event's width is off by, as the layout rounds it to the screen's pixels.
 */
const APART = 1;

/**
 * How much narrower than its room the content gets at most, in points. A drag of the scrubber takes
 * a point or two, and this is for a scroll view that says nothing for dozens of moves.
 */
const NARROWER = 64;

/**
 * How wide the scroll view's content is for `view`. An event says how wide the content was as it was
 * sent, and nothing else of what was there. So a move of the content takes a few points of it at the
 * right edge, where no one sees it, and its events tell by that which move they came after.
 */
export const contentWidthOf = ({ widths, grid }: Pick<View, "widths" | "grid">): number =>
  widths.at(-1) ?? grid.ruling.width;

/** Whether an event of content `width` wide is of content that was to be `asked` wide. */
export const isOfWidth = (width: number, asked: number): boolean => {
  "worklet";

  return Math.abs(width - asked) < APART / 2;
};

/**
 * The content's widths after one more move, the last one for that: the widest in `room` that none of
 * `widths` is. Those are of the moves whose events can still be on their way, so no two moves are
 * taken for one another, whatever room each has. Once that is `NARROWER` the content has its room
 * again, and an event of it is taken to be of the last move that had it.
 */
export const withNextWidth = (
  widths: ReadonlyArray<number>,
  room: number,
): ReadonlyArray<number> => {
  let width = room;

  while (widths.some((other) => Math.abs(other - width) < APART)) width -= APART;

  return [...widths, width < room - NARROWER ? room : width];
};

/** What of a view tells where its events were sent from. */
type Shown = Pick<View, "moves" | "shift" | "jumps" | "top" | "widths" | "grid">;

/** What a scroll event says. */
interface Scroll {
  readonly y: number;
  /** How wide the content was. */
  readonly width: number;
  /** When it is read, in milliseconds. */
  readonly when: number;
}

/** What the scroll view showed after a move. */
interface Frame {
  readonly move: number;
  readonly width: number;
  readonly shift: number;
  readonly jumps: number;
}

/** How long after the last scroll nothing moves any more. */
export const STILL_MS = 100;

/** Before anything is on the screen: of no jump, so it says nothing of any view. */
const NOWHERE: Seen = { at: 0, move: -1, jumps: -1, isHeard: false };

/** The scroll view before it has a grid, from which it says where the large title puts it. */
const EMPTY: Frame = { move: -1, width: 0, shift: 0, jumps: 0 };

/** Follows one scroll view. */
export interface ScrollFollower {
  /** To call with each view as it goes to the screen, before any event is read after it. */
  readonly show: (view: Shown) => void;
  /**
   * Takes in an event. Answers how fast the view goes in points per second, or null for an event
   * that says nothing of where the view is now: one sent ahead of the last jump, or the first of a
   * width no move gave the content.
   */
  readonly read: (scroll: Scroll) => number | null;
  readonly seen: () => Seen;
}

export const followScroll = (): ScrollFollower => {
  /** What was shown since the last event, in order. Events come in order too, so none is of before. */
  let frames: ReadonlyArray<Frame> = [EMPTY];
  let seen = NOWHERE;
  let last: { readonly at: number; readonly when: number } | null = null;
  /** The last event of a width no move gave the content, and the last move shown by then. */
  let strange: { readonly width: number; readonly move: number | undefined } | null = null;

  /**
   * Which of `frames` an event is of. A scroll view that says twice in a row, with no move in between,
   * that its content has a width no move gave it shows the last move by now, laid out otherwise than
   * asked. It would say so for as long as the view stays, so from then on it is believed.
   */
  const indexOf = (width: number): number => {
    const index = frames.findLastIndex((each) => isOfWidth(width, each.width));
    const was = strange;
    const move = frames.at(-1)?.move;

    strange = index === -1 ? { width, move } : null;

    return was !== null && was.width === strange?.width && was.move === move
      ? frames.length - 1
      : index;
  };

  return {
    show: (view) => {
      const { moves, shift, jumps, top } = view;

      if (frames.at(-1)?.move !== moves) {
        frames = [...frames, { move: moves, width: contentWidthOf(view), shift, jumps }];
      }

      if (jumps === seen.jumps) return;

      seen = { ...seen, at: top - shift, jumps, isHeard: false };
      last = null;
    },
    read: ({ y, width, when }) => {
      const index = indexOf(width);
      const frame = frames[index];

      if (frame === undefined) return null;

      frames = frames.slice(index);
      seen = { ...seen, move: frame.move };

      if (frame.jumps !== seen.jumps) return null;

      const at = y - frame.shift;
      const past = last === null ? Number.POSITIVE_INFINITY : Math.max(1, when - last.when);
      const speed = last === null || past > STILL_MS ? 0 : ((at - last.at) / past) * 1000;

      seen = { ...seen, at, isHeard: true };
      last = { at, when };

      return speed;
    },
    seen: () => seen,
  };
};
