/**
 * The photos of a list side by side, a page each, as the viewer's scroll view has them. A pure
 * reducer, so the photo on the screen staying there while others come and go is a property of these
 * functions and not of a scroll view.
 *
 * The scroll view holds a stretch of the list around the open photo, since iOS places nothing well
 * millions of points away. Its pages are numbered slots. Only those around the open photo are drawn.
 */
import type { ShownPhotos } from "@lar-media/photos-core/photo-list";
import { monthOf, neighborsOf } from "@lar-media/photos-core/neighbors";
import { isBefore, isMonthBefore } from "@lar-media/photos-core/tile";
import type { MonthBucket, Order, Tile, Want } from "@lar-media/photos-core/tile";

/** The list the photos are of. */
export interface Listed {
  readonly months: ReadonlyArray<MonthBucket>;
  readonly tiles: ShownPhotos["tiles"];
  readonly order: Order;
}

/** A photo in its slot. */
interface Page {
  readonly slot: number;
  readonly tile: Tile;
}

/** The viewer's photos. */
export interface Strip {
  readonly listed: Listed;
  /** The open photo: the one in the middle, or the last one that was, while the middle has none. */
  readonly at: Tile;
  readonly slot: number;
  /** The slot in the middle of the screen, whose photo may not be loaded yet. */
  readonly seen: number;
  /** How many slots the scroll view has. */
  readonly slots: number;
  /** The photos that are drawn, in order. */
  readonly pages: ReadonlyArray<Page>;
  /**
   * The pages a finger took hold of. They stay as they are and where they are until the scroll view
   * rests, whatever becomes of their photos: iOS ends a drag whose view goes, in the middle of it.
   */
  readonly held: ReadonlyArray<Page>;
  /** The tiles to load to draw them. */
  readonly wants: ReadonlyArray<Want>;
  /** Where the last jump sent the scroll view, in the frame that has the photos there. */
  readonly sentTo: number;
  /** How many jumps there were. */
  readonly jumps: number;
}

export type StripEvent =
  /** The list changed. Nothing moves until the scroll view rests. */
  | { readonly kind: "changed"; readonly listed: Listed; readonly isAtRest: boolean }
  /** A finger took hold of the scroll view, which stood `at` so many slots. */
  | { readonly kind: "held"; readonly at: number }
  /** Another slot is in the middle of the screen. */
  | { readonly kind: "moved"; readonly to: number }
  | { readonly kind: "rested" }
  /** The screen turned or was resized, so the scroll view has to be sent to its slot again. */
  | { readonly kind: "turned" };

/** How many photos are drawn on either side of the one in the middle. */
export const AROUND = 2;

/** How many slots there are on either side of the photo a stretch is made around. */
export const REACH = 200;

/** How close to the end of its stretch, that is not the list's, the open photo rests at most. */
const MARGIN = 50;

/** Where a photo is in its list: how many are before it, and how many there are with it. */
interface Rank {
  readonly before: number;
  readonly of: number;
}

/**
 * Where `at` is, or would be if it is gone from the list. Null while its month is not loaded, since
 * only the photos of its month say how many of them are before it.
 */
const rankOf = ({ months, tiles, order }: Listed, at: Tile): Rank | null => {
  const own = monthOf(at);
  const held = tiles.get(own);
  const has = months.some(({ month }) => month === own);

  if (has && held === undefined) return null;

  let before = 0;
  let of = 0;

  for (const { month, count } of months) {
    const size = month === own && held !== undefined ? sizeOf(held, count) : count;

    if (isMonthBefore(order, month, own)) before += size;

    of += size;
  }

  const loaded = has ? (held?.tiles ?? []) : [];

  return {
    before: before + loaded.filter((tile) => isBefore(order, tile, at)).length,
    of: of + (loaded.some(({ id }) => id === at.id) ? 0 : 1),
  };
};

/** How many photos a month has: its own word once all are loaded, which can be ahead of the count. */
const sizeOf = (
  { tiles, done }: { readonly tiles: ReadonlyArray<Tile>; readonly done: boolean },
  count: number,
): number => (done ? tiles.length : Math.max(count, tiles.length));

/** The photos `count` steps from `at` on one side, as far as they are loaded, the nearest first. */
const walk = (
  { months, tiles, order }: Listed,
  at: Tile,
  way: "before" | "after",
  count: number,
): Pick<Strip, "wants"> & { readonly found: ReadonlyArray<Tile>; readonly isEnd: boolean } => {
  const except = new Set([at.id]);
  const found: Array<Tile> = [];
  const wants: Array<Want> = [];
  let from: Tile = at;

  while (found.length < count) {
    const beside = neighborsOf(months, tiles, order, from, except);
    const next = beside[way];

    wants.push(...beside.wants);

    if (!next) return { found, wants, isEnd: next === null };

    found.push(next);
    from = next;
  }

  return { found, wants, isEnd: false };
};

/** Each month once, with the most that is asked of it. */
const together = (wants: ReadonlyArray<Want>): ReadonlyArray<Want> => {
  const counts = new Map<string, number>();

  for (const { month, count } of wants) counts.set(month, Math.max(count, counts.get(month) ?? 0));

  return [...counts].map(([month, count]) => ({ month, count }));
};

/** The photo as the list has it now, be it in another month, or as it was. */
const fresh = ({ tiles }: Listed, at: Tile): Tile => {
  const own = tiles.get(monthOf(at));

  for (const held of own === undefined ? tiles.values() : [own, ...tiles.values()]) {
    const found = held.tiles.find(({ id }) => id === at.id);

    if (found !== undefined) return found;
  }

  return at;
};

/** The pages a finger that comes down at `at` may be on: two of them while the one slides in. */
const pagesAt = ({ pages }: Strip, at: number): ReadonlyArray<Page> =>
  pages.filter(({ slot }) => slot === Math.floor(at) || slot === Math.ceil(at));

/**
 * The photos whose film or clip may go on: the one in the middle, and those a finger took hold of,
 * as it may be on the player. Keys and VoiceOver hold nothing.
 */
export const mayPlay = ({ at, held }: Strip): ReadonlyArray<Tile> => [
  at,
  ...held.map(({ tile }) => tile),
];

/**
 * The pages with the held ones as they were, in place of what would be there now. One that comes
 * over from the other side of them is left out, since a view it passes is taken out and put in again.
 */
const withHeld = (
  pages: ReadonlyArray<Page>,
  { held, pages: last }: Pick<Strip, "held" | "pages">,
): ReadonlyArray<Page> => {
  const [first] = held;

  if (first === undefined) return pages;

  const isOver = ({ slot, tile }: Page): boolean => {
    const was = last.find((one) => one.tile.id === tile.id);

    return was !== undefined && was.slot < first.slot !== slot < first.slot;
  };

  const isIn = (page: Page): boolean =>
    held.some(({ slot, tile }) => slot === page.slot || tile.id === page.tile.id);

  const others = pages.filter((page) => !isIn(page) && !isOver(page));

  return [
    ...others.filter(({ slot }) => slot < first.slot),
    ...held,
    ...others.filter(({ slot }) => slot > first.slot),
  ];
};

/** Draws the photos around the middle, and opens the one that is there. */
const drawn = (strip: Strip): Strip => {
  const { listed, at, slot, seen } = strip;
  const before = walk(listed, at, "before", AROUND + Math.max(0, slot - seen));
  const after = walk(listed, at, "after", AROUND + Math.max(0, seen - slot));

  const around = [
    ...before.found.flatMap((_, step) => {
      const tile = before.found.at(-1 - step);

      return tile === undefined ? [] : [{ tile, slot: slot - before.found.length + step }];
    }),
    { tile: at, slot },
    ...after.found.map((tile, step) => ({ tile, slot: slot + step + 1 })),
  ].filter((page) => page.slot >= 0);

  const pages = withHeld(around, strip);
  const next = { ...strip, pages, wants: together([...before.wants, ...after.wants]) };
  const middle = pages.find((page) => page.slot === seen);

  if (middle !== undefined && middle.slot !== slot) {
    return drawn({ ...next, at: middle.tile, slot: middle.slot });
  }

  // Past the first or the last photo there is nothing to wait for, so that one opens.
  const first = { at: before.found.at(-1) ?? at, slot: slot - before.found.length };
  const last = { at: after.found.at(-1) ?? at, slot: slot + after.found.length };

  if (before.isEnd && seen < first.slot) return ended(next, first);

  return after.isEnd && seen > last.slot ? ended(next, last) : next;
};

/** Opens the photo at the end of the list, and sends the scroll view to it. */
const ended = (strip: Strip, end: Pick<Strip, "at" | "slot">): Strip =>
  drawn(sent({ ...strip, ...end, seen: end.slot }));

const sent = (strip: Strip): Strip => ({
  ...strip,
  sentTo: strip.slot,
  jumps: strip.jumps + 1,
});

/** The stretch of the list around a photo of this rank. */
const stretchAround = ({ before, of }: Rank): Pick<Strip, "slot" | "seen" | "slots"> => {
  const first = Math.max(0, before - REACH);

  return { slot: before - first, seen: before - first, slots: Math.min(of - first, 2 * REACH + 1) };
};

/**
 * Makes the ends of the scroll view the ends of the list again, once it rests: photos may have come
 * or gone before the open one, or the end of the stretch may be near.
 */
const settled = (strip: Strip): Strip => {
  const { listed, at, slot, seen } = strip;

  // The one in the middle is still to load.
  if (seen !== slot) return strip;

  const rank = rankOf(listed, at);

  if (rank === null) return strip;

  const first = rank.before - slot;
  const slots = Math.min(rank.of - first, 2 * REACH + 1);
  const isStartRight = first === 0 || (first > 0 && slot >= MARGIN);
  const isEndRight = first + slots === rank.of || slots - slot > MARGIN;

  if (isStartRight && isEndRight) return slots === strip.slots ? strip : { ...strip, slots };

  return drawn(sent({ ...strip, ...stretchAround(rank) }));
};

/** Lets go of the held pages, which are then as the list has them. */
const released = (strip: Strip): Strip =>
  strip.held.length === 0
    ? strip
    : drawn({ ...strip, at: fresh(strip.listed, strip.at), held: [] });

/** The strip as `at` opens. */
export const openStrip = (listed: Listed, opened: Tile): Strip => {
  const at = fresh(listed, opened);
  const { slot, seen, slots } = stretchAround(rankOf(listed, at) ?? { before: 0, of: 1 });

  return drawn({
    listed,
    at,
    slot,
    seen,
    slots,
    pages: [],
    held: [],
    wants: [],
    sentTo: slot,
    jumps: 0,
  });
};

/** The strip after `event`. */
export const nextStrip = (strip: Strip, event: StripEvent): Strip => {
  if (event.kind === "changed") {
    const { listed } = event;
    const next = drawn({ ...strip, listed, at: fresh(listed, strip.at) });

    return event.isAtRest ? settled(next) : next;
  }

  if (event.kind === "held") return { ...strip, held: pagesAt(strip, event.at) };

  if (event.kind === "moved") {
    return event.to === strip.seen ? strip : drawn({ ...strip, seen: event.to });
  }

  return event.kind === "rested" ? settled(released(strip)) : sent(strip);
};

/** Where keys are taking the scroll view, in the frame after so many jumps. */
export interface Heading {
  readonly slot: number;
  readonly jumps: number;
}

/**
 * Where a key that turns `by` pages takes the scroll view. Keys count from where the last one is
 * still on its way to, so each turns a page however fast they come. Null when there is no page.
 */
export const headingBy = (
  { seen, slots, jumps }: Strip,
  last: Heading | null,
  by: number,
): Heading | null => {
  const from = last?.jumps === jumps ? last.slot : seen;
  const slot = Math.min(slots - 1, Math.max(0, from + by));

  return slot === from ? null : { slot, jumps };
};

/** Whether the slot in the middle has the open photo, and is not one whose photo still loads. */
export const isAtPhoto = ({ slot, seen }: Strip): boolean => slot === seen;

/** The photo beside the open one, as far as it is loaded. */
export const beside = ({ pages, slot }: Strip, way: "before" | "after"): Tile | null =>
  pages.find((page) => page.slot === slot + (way === "before" ? -1 : 1))?.tile ?? null;
