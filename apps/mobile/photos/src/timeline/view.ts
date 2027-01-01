/**
 * The timeline's state as the person scrolls, pinches, and turns the device, and as photos load,
 * arrive, and leave. A pure reducer, so what the person looks at staying put is a property of these
 * functions and not of a scroll view.
 */
import {
  blockIndexAt,
  blocksBetween,
  topOfPlace,
  topWithMost,
} from "@lar-media/photos-core/places";
import { isInSpan } from "@lar-media/photos-core/months";
import type { MonthSpan } from "@lar-media/photos-core/months";
import type { Place } from "@lar-media/photos-core/places";
import type { MonthBucket, MonthTiles, Spot } from "@lar-media/photos-core/tile";

import { withNextWidth } from "./follow-scroll";
import {
  cellAt,
  cornerOf,
  cornerOfPhoto,
  isSameRuling,
  layoutGrid,
  runBetween,
  sideOf,
  stepOf,
} from "./grid";
import type { Cell, Grid, Ruling } from "./grid";

/** The photos to draw, and the room they are drawn in. */
export interface Given {
  readonly months: ReadonlyArray<MonthBucket>;
  readonly tiles: ReadonlyMap<string, MonthTiles>;
  readonly ruling: Ruling;
  /** The scroll view's height. The bars lie over it. */
  readonly height: number;
  /** How much of its top is under the header, once the large title is away. */
  readonly bar: number;
  /** How much of its bottom is under the tab bar. */
  readonly foot: number;
}

/** The stretch of the timeline whose photos are drawn. */
interface Band {
  readonly from: number;
  readonly to: number;
}

/** What stays put on the screen when the grid changes. */
interface Anchor {
  /** The loaded photos in sight, in order, each with its distance from the header. */
  readonly photos: ReadonlyArray<Spot & { readonly offset: number }>;
  /** The first photo in sight, loaded or not. */
  readonly first: (Cell & { readonly offset: number }) | null;
  /** How high its photos are. */
  readonly side: number;
}

/** What the timeline shows. */
export interface View {
  readonly given: Given;
  readonly grid: Grid;
  /** Where the scroll view is to show the timeline from, as of the last change or jump. */
  readonly top: number;
  /**
   * How far the scroll view was moved in all so what is in it stays put. A view of its content
   * stands here, and the scroll view goes along with that as the new grid appears.
   */
  readonly shift: number;
  /** Where the last jump sent the scroll view, in the frame the photos there appear. */
  readonly sentTo: number | null;
  /** How many jumps there were. */
  readonly jumps: number;
  /** How many times the content moved in the scroll view, by its `shift`, a jump, or its width. */
  readonly moves: number;
  /**
   * How wide the content is after each of the last moves, back to the one the scroll view was last
   * heard from: its events say by that which move they came after.
   */
  readonly widths: ReadonlyArray<number>;
  readonly band: Band;
  /** The month the person jumped to, or one past them all for the end, until they scroll away. */
  readonly aim: string | null;
  /**
   * What was in sight before the grid's ruling changed, until the person moves on. Each new ruling
   * starts from it, so a device turned back and forth comes back to the same photos.
   */
  readonly before: Anchor | null;
}

/** Where the scroll view last said it is. */
export interface Seen {
  /**
   * How far down it is, less the `shift` of the grid it showed then. That stays the same while the
   * grid changes under the person, so it holds for a state that is not on the screen yet.
   */
  readonly at: number;
  /** The last of the view's `moves` that the scroll view was heard from, -1 before any. */
  readonly move: number;
  /** The `jumps` there were by then: after another one it is somewhere else. */
  readonly jumps: number;
  /** Whether it said so since the last jump, or is only taken to be where that sent it. */
  readonly isHeard: boolean;
}

/** Where the fingers of a pinch are, from the corner of the scroll view. */
export interface Pinched {
  readonly x: number;
  readonly y: number;
}

/** What happened to the view. */
export type ViewEvent =
  | {
      /** The photos, or the room for them, changed. */
      readonly kind: "changed";
      readonly given: Given;
      readonly seen: Seen;
      /** The fingers that changed the number of columns, whose photo stays under them. */
      readonly pinched?: Pinched | null;
    }
  | {
      readonly kind: "scrolled";
      readonly seen: Seen;
      /** Points per second, below 0 toward the newest photos. */
      readonly speed: number;
    }
  /** The person took hold of the scroll view, so where it was put last is where they were. */
  | { readonly kind: "taken" }
  | { readonly kind: "jumped"; readonly place: Place; readonly seen: Seen }
  /** A photo is to be in sight, as the one the viewer has open over the grid. */
  | { readonly kind: "revealed"; readonly photo: Spot; readonly seen: Seen };

/** How far past the view photos are drawn, in views: ahead of a scroll, and behind it. */
const AHEAD = 1.5;

const BEHIND = 0.5;

/** The same with no scroll going on. */
const AROUND = 1;

/** How little of that may be left before the band moves on. */
const LEAST = 0.4;

/** Views per second from which a scroll has a direction to draw ahead in. */
const HEADING_ON = 1;

const bandAround = (top: number, height: number, speed: number): Band => {
  const down = speed > HEADING_ON * height;
  const up = speed < -HEADING_ON * height;
  const above = up ? AHEAD : down ? BEHIND : AROUND;
  const below = down ? AHEAD : up ? BEHIND : AROUND;

  return { from: top - above * height, to: top + (1 + below) * height };
};

/** Whether `band` still holds the view at `top` with enough photos around it. */
const bandHolds = ({ band, given: { height } }: View, top: number): boolean =>
  top - LEAST * height >= band.from && top + (1 + LEAST) * height <= band.to;

/** Where the scroll view shows the newest photos right below the header. */
const firstTop = ({ bar }: Given): number => -bar;

/** The furthest the scroll view goes. */
export const lastTop = ({ grid, given }: Pick<View, "grid" | "given">): number =>
  Math.max(firstTop(given), grid.height + given.foot - given.height);

const within = (next: Pick<View, "grid" | "given">, top: number): number =>
  Math.min(lastTop(next), Math.max(firstTop(next.given), top));

/** Whether the view is at the newest photos, or over them where the large title is. */
const isAtStart = (top: number, given: Given): boolean => top <= firstTop(given) + 1;

/** What a person sees, between the bars. */
const sightAt = (top: number, { height, bar, foot }: Given): Band => ({
  from: top + bar,
  to: top + height - foot,
});

const monthsInSight = ({ grid, given }: View, top: number) => {
  const { from, to } = sightAt(top, given);

  return blocksBetween(grid, from, to);
};

/** The months that hold still: those in sight, or none at the newest photos. */
const stillMonths = (view: View, top: number): MonthSpan | null => {
  const inSight = isAtStart(top, view.given) ? [] : monthsInSight(view, top);
  const first = inSight[0]?.month;
  const last = inSight.at(-1)?.month;

  return first === undefined || last === undefined ? null : { first, last };
};

const anchorAt = (view: View, top: number): Anchor => {
  const { grid } = view;
  const { from, to } = sightAt(top, view.given);

  const cells = monthsInSight(view, top).flatMap((block) => {
    const { start, end } = runBetween(block, grid.ruling, from, to);

    return Array.from({ length: end - start }, (_, at) => ({
      month: block.month,
      index: start + at,
      id: block.tiles[start + at]?.id,
      offset: block.top + cornerOf(start + at, grid.ruling).top - from,
    }));
  });

  return {
    photos: cells.flatMap(({ id, month, offset }) =>
      id === undefined ? [] : [{ id, month, offset }],
    ),
    first: cells[0] ?? null,
    side: sideOf(grid.ruling),
  };
};

/** Where the sight must start for each photo of the anchor still in its month to stay put. */
const startsOf = (grid: Grid, { photos }: Anchor): ReadonlyArray<number> => {
  const inMonths = Map.groupBy(photos, ({ month }) => month);

  return grid.blocks.flatMap((block) => {
    const held = inMonths.get(block.month);

    if (held === undefined) return [];

    const indexes = new Map(block.tiles.map(({ id }, index) => [id, index]));

    return held.flatMap(({ id, offset }) => {
      const index = indexes.get(id);

      return index === undefined ? [] : [block.top + cornerOf(index, grid.ruling).top - offset];
    });
  });
};

/**
 * The same for the photos of the anchor between `from` and `to`, whichever month they are in now.
 * One whose date took it out of there is not followed.
 */
const startsInSight = (
  grid: Grid,
  { photos }: Anchor,
  { from, to }: Band,
): ReadonlyArray<number> => {
  const offsets = new Map(photos.map(({ id, offset }) => [id, offset]));

  return blocksBetween(grid, from, to).flatMap((block) => {
    const { start, end } = runBetween(block, grid.ruling, from, to);

    return block.tiles.slice(start, end).flatMap(({ id }, at) => {
      const offset = offsets.get(id);

      return offset === undefined
        ? []
        : [block.top + cornerOf(start + at, grid.ruling).top - offset];
    });
  });
};

/** Where a photo's square starts; the start of the next month when its own is gone. */
const topOfCell = (grid: Grid, { month, index }: Cell): number => {
  const block = grid.blocks.find((each) => each.month === month);

  return block === undefined
    ? topOfPlace(grid, { month, share: 0 })
    : block.top + cornerOf(Math.min(index, block.count - 1), grid.ruling).top;
};

/**
 * Where the sight must start for its first photo to be first again. As much of it stays under the
 * header as was, by its own size.
 */
const startOfFirst = (grid: Grid, { first, side }: Anchor): number | undefined => {
  if (first === null) return undefined;

  const { offset } = first;

  return topOfCell(grid, first) - (offset < 0 ? (offset / side) * sideOf(grid.ruling) : offset);
};

/** The least two jumps to one place differ by, so the scroll view goes there each time. */
const AGAIN = 0.01;

/** `view` with the scroll view sent to `to`, wherever it is. */
const sent = (view: View, to: number): View => ({
  ...view,
  top: to,
  sentTo: view.sentTo === to ? to - AGAIN : to,
  jumps: view.jumps + 1,
});

/** The least the view is moved by. */
const LEAST_MOVE = 0.5;

const isRuledAnew = (one: Ruling, other: Ruling): boolean =>
  one.width !== other.width || one.columns !== other.columns;

/** Where the scroll view is by now, in the grid of the view. */
interface Here {
  readonly top: number;
  /** Whether it went where the last jump sent it: until it says so, that can still be ahead. */
  readonly isThere: boolean;
}

/** The view on another grid or room, moved from where it is so its sight starts at `start`. */
const heldAt = (
  view: View,
  next: Pick<View, "given" | "grid">,
  { top, isThere }: Here,
  start: number,
): View => {
  const reached = within(next, start - next.given.bar);

  // Over the newest photos is the large title, which the scroll view keeps there by itself. Past
  // the last ones it is on its way back.
  const mayStay = top <= lastTop(next) || top > lastTop(view);

  const stays =
    (mayStay && Math.abs(start - next.given.bar - top) < LEAST_MOVE) ||
    (isAtStart(top, view.given) && isAtStart(reached, next.given));

  const to = stays ? top : reached;
  const held = { ...view, ...next, band: bandAround(to, next.given.height, 0) };

  // The scroll view goes along with its content, and on with a scroll. But first it comes back from
  // past the end of content that got shorter, so then it is sent there. So it is when it may not
  // have gone where it was sent last, or moves by itself for another reason, as it does when the
  // device turns: it can't go along from there.
  const isSent =
    !stays &&
    (!isThere || top > lastTop(next) || isRuledAnew(view.given.ruling, next.given.ruling));

  return isSent ? sent(held, to) : { ...held, top: to, shift: view.shift + to - top };
};

const hereIn = (view: View, { at, jumps, isHeard }: Seen): Here =>
  jumps === view.jumps
    ? { top: at + view.shift, isThere: isHeard || view.sentTo === null }
    : { top: view.top, isThere: false };

const changed = (view: View, given: Given, here: Here, pinched: Pinched | null): View => {
  const { top } = here;
  const { months, tiles, ruling } = given;
  const grid = layoutGrid({ months, tiles, still: stillMonths(view, top) }, ruling, view.grid);
  const next = { given, grid };

  if (pinched !== null) {
    const y = top + pinched.y;
    const cell = cellAt(view.grid, pinched.x, y);

    if (cell !== null) {
      const share = (y - topOfCell(view.grid, cell)) / stepOf(view.grid.ruling);
      const under = topOfCell(grid, cell) + share * stepOf(ruling);

      return {
        ...heldAt(view, next, here, under - pinched.y + given.bar),
        before: null,
        aim: null,
      };
    }
  }

  // At the newest photos the ones that arrive show at once, so nothing is held there.
  if (isAtStart(top, view.given) && view.before === null) return heldAt(view, next, here, 0);

  const ruledAnew = isRuledAnew(view.given.ruling, ruling);
  const anchor = (ruledAnew ? view.before : null) ?? anchorAt(view, top);
  const first = startOfFirst(grid, anchor) ?? top + view.given.bar;

  // The photos that stayed in their months count first, then any that are still in sight.
  const start = ruledAnew
    ? first
    : (topWithMost(startsOf(grid, anchor), stepOf(ruling)) ??
      topWithMost(startsInSight(grid, anchor, sightAt(first - given.bar, given)), stepOf(ruling)) ??
      first);

  return { ...heldAt(view, next, here, start), before: ruledAnew ? anchor : view.before };
};

/**
 * How far from where it was put the scroll view may be with no hand on it, in views. It moves a
 * little by itself, as when the bars change with a turn of the device; further is somebody's doing,
 * as with VoiceOver.
 */
const BY_ITSELF = 0.5;

const settled = (view: View): View =>
  view.aim === null && view.before === null ? view : { ...view, aim: null, before: null };

/** Whether photos that arrived wait in a month that is out of sight by now. */
const mayLetIn = (view: View, top: number): boolean => {
  const { grid } = view;

  if (!grid.isHolding) return false;

  const still = stillMonths(view, top);

  return [
    ...grid.blocks.filter(({ loaded, tiles }) => loaded > tiles.length),
    ...grid.shown.heldOut,
  ].some(({ month }) => still === null || !isInSpan(grid.order, month, still));
};

const scrolled = (view: View, here: Here, speed: number): View => {
  const { top } = here;
  const isNear = Math.abs(top - view.top) <= BY_ITSELF * view.given.height;
  const moved = isNear ? view : settled(view);

  if (mayLetIn(moved, top)) return changed(moved, moved.given, here, null);

  return bandHolds(moved, top)
    ? moved
    : { ...moved, top, band: bandAround(top, moved.given.height, speed) };
};

const wentTo = (view: View, place: Place): View => {
  const to = within(view, topOfPlace(view.grid, place) - view.given.bar);

  return {
    ...sent(view, to),
    aim: place.month,
    before: null,
    band: bandHolds(view, to) ? view.band : bandAround(to, view.given.height, 0),
  };
};

const jumped = (view: View, place: Place): View => {
  const there = wentTo(view, place);

  if (!mayLetIn(there, there.top)) return there;

  // What waited shows with the jump, so the grid is new and nothing has to stay put for it.
  const { given, grid } = there;
  const still = stillMonths(there, there.top);

  return wentTo({ ...view, grid: layoutGrid({ ...given, still }, given.ruling, grid) }, place);
};

/** The view with all of a photo's square in sight, in the middle if it was not. */
const revealed = (view: View, { top }: Here, photo: Spot): View => {
  const corner = cornerOfPhoto(view.grid, photo);

  if (corner === null) return view;

  const side = sideOf(view.grid.ruling);
  const { from, to } = sightAt(top, view.given);

  if (corner.top >= from && corner.top + side <= to) return view;

  const reached = within(view, corner.top - view.given.bar - (to - from - side) / 2);

  return {
    ...sent(settled(view), reached),
    band: bandHolds(view, reached) ? view.band : bandAround(reached, view.given.height, 0),
  };
};

const opened = (given: Given): View => {
  const top = firstTop(given);

  return {
    given,
    grid: layoutGrid(given, given.ruling),
    top,
    shift: 0,
    sentTo: null,
    jumps: 0,
    moves: 0,
    widths: withNextWidth([], given.ruling.width),
    band: bandAround(top, given.height, 0),
    aim: null,
    before: null,
  };
};

const isSameGiven = (one: Given, other: Given): boolean =>
  one.months === other.months &&
  one.tiles === other.tiles &&
  isSameRuling(one.ruling, other.ruling) &&
  one.height === other.height &&
  one.bar === other.bar &&
  one.foot === other.foot;

const after = (view: View, event: ViewEvent): View => {
  if (event.kind === "taken") return settled(view);

  if (event.kind === "jumped") return jumped(view, event.place);

  if (event.kind === "scrolled") return scrolled(view, hereIn(view, event.seen), event.speed);

  if (event.kind === "revealed") return revealed(view, hereIn(view, event.seen), event.photo);

  const { given, seen, pinched = null } = event;

  return pinched === null && isSameGiven(view.given, given)
    ? view
    : changed(view, given, hereIn(view, seen), pinched);
};

/** `next` as another move of the content than `view`, if it is one. */
const counted = (view: View, next: View, event: ViewEvent): View => {
  const { width } = next.given.ruling;

  const isSame =
    next.shift === view.shift && next.jumps === view.jumps && width === view.given.ruling.width;

  if (isSame || event.kind === "taken") return next;

  const first = view.moves + 1 - view.widths.length;
  const widths = view.widths.slice(Math.max(0, event.seen.move - first));

  return { ...next, moves: view.moves + 1, widths: withNextWidth(widths, width) };
};

/** The view after `event`. The first event must be `changed`, which measures the screen. */
export const nextView = (view: View | null, event: ViewEvent): View | null => {
  if (event.kind === "changed") {
    const { ruling, height } = event.given;

    if (ruling.width <= 0 || height <= 0) return view;

    if (view === null) return opened(event.given);
  }

  if (view === null) return null;

  return counted(view, after(view, event), event);
};

/** The index of the month the person is at when the scroll view is at `top`. */
export const monthAt = (view: View, top: number): number => {
  const { grid, given, aim } = view;
  const last = grid.blocks.length - 1;

  if (aim !== null) {
    const at = grid.blocks.findIndex(({ month }) => month <= aim);

    return at === -1 ? last : at;
  }

  return top >= lastTop(view) - 1 ? last : blockIndexAt(grid, Math.max(0, top + given.bar));
};
