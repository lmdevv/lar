/**
 * Which photos are selected: one record of them, and at most one range that is still loading.
 *
 * A range is fixed when it is made. Of the photos loaded then, it takes the ones between its ends and
 * leaves out the others for good. The part of a month that was not loaded gives, once it is, the
 * photos between the two ends, whose places are kept from when the person picked them. So
 * photos that arrive, leave, or change their date later never move a range, and an end that is gone
 * still ends it.
 *
 * What a person does with a selection may not be undone, so in doubt it holds too little.
 */
import type { ShownMonth, ShownMonths } from "./months";
import { isBefore, isMonthBefore } from "./tile";
import type { MonthTiles, Order, Picked, Spot, Tile, Want } from "./tile";

/** The photos after one and before another, neither of them included; null for no limit. */
interface Stretch {
  readonly after: Picked | null;
  readonly before: Picked | null;
}

/** What a range still waits for. */
interface PendingRange {
  /** The months it takes photos from once they are all loaded, and which stretch of each. */
  readonly waiting: ReadonlyMap<string, Stretch>;
  /** Photos it never takes: those loaded and not selected when it was made, or that left since. */
  readonly leftOut: ReadonlySet<string>;
  /** Whether nothing was picked since, so the next range replaces it. */
  readonly latest: boolean;
}

interface Parts {
  /** The selected photos by id, each where it was when it was picked. */
  readonly photos: ReadonlyMap<string, Picked>;
  /** The one of them last picked on its own, where a range starts. Null once it is not selected. */
  readonly start: Picked | null;
  /** The ids that the last range from `start` added, which the next one replaces. */
  readonly range: ReadonlySet<string>;
}

/**
 * The selected photos. One whose range is still loading has a part of them, so an action takes only
 * one with nothing left to gather.
 */
export interface Selection extends Parts {
  /** The range that is still loading, or null. */
  readonly gathering: PendingRange | null;
}

const NO_IDS: ReadonlySet<string> = new Set();

/** A selection of these parts. Its start is one of its photos, or there is none. */
const selectionOf = (
  { photos, start, range }: Parts,
  gathering: PendingRange | null,
): Selection => {
  const from = start === null ? null : (photos.get(start.id) ?? null);

  return { photos, start: from, range, gathering };
};

/** Nothing selected. */
export const NOTHING = selectionOf({ photos: new Map(), start: null, range: NO_IDS }, null);

/** Whether photos are selected or on their way to be, so a press picks instead of opening. */
export const isPicking = ({ photos, gathering }: Selection): boolean =>
  photos.size > 0 || gathering !== null;

/** Selects a photo, where the next range then starts, or takes it out, and then none does. */
const withPhoto = (selection: Selection, photo: Picked, selected: boolean): Selection => {
  const { gathering } = selection;
  const photos = new Map(selection.photos);
  const leftOut = new Set(gathering?.leftOut);

  if (selected) photos.set(photo.id, photo);
  else {
    photos.delete(photo.id);
    leftOut.add(photo.id);
  }

  return selectionOf(
    { photos, start: photo, range: NO_IDS },
    gathering === null ? null : { ...gathering, leftOut, latest: false },
  );
};

/** Selects a photo, or takes it out. */
export const togglePhoto = (selection: Selection, photo: Picked): Selection =>
  withPhoto(selection, photo, !selection.photos.has(photo.id));

/** The loaded photos of a stretch, whose ends hold their places when they are gone. */
const tilesIn = (
  tiles: ReadonlyArray<Tile>,
  { after, before }: Stretch,
  order: Order,
): ReadonlyArray<Tile> =>
  tiles.filter(
    (tile) =>
      (after === null || isBefore(order, after, tile)) &&
      (before === null || isBefore(order, tile, before)),
  );

/** The photo at `spot` as it is now; null when it is not loaded. */
export const pickedAt = (layout: ShownMonths, { month, id }: Spot): Picked | null => {
  const block = layout.blocks.find((each) => each.month === month);
  const tile = block?.tiles.find((each) => each.id === id);

  return tile === undefined ? null : { ...tile, month };
};

/**
 * The selected photos that are gone: another date or month has them now, or their month is all loaded
 * without them, or holds only photos that arrived since, or its loaded part goes past their place
 * without them. One that is only not loaded stays.
 *
 * @param since - A layout that none was gone from, whose unchanged months are not looked at.
 */
const goneFrom = (
  photos: Parts["photos"],
  layout: ShownMonths,
  since: ShownMonths | null,
): ReadonlyArray<string> => {
  const before = new Map(
    [...(since?.blocks ?? []), ...(since?.heldOut ?? [])].map(({ month, from }) => [
      month,
      from.loaded,
    ]),
  );

  const isChanged = ({ month, from }: ShownMonth): boolean => before.get(month) !== from.loaded;
  /** The last loaded photo of each month that is there and not all loaded, null for none. */
  const ends = new Map<string, Tile | null>();
  const found = new Map<string, Picked>();

  for (const block of layout.blocks) {
    const { tiles, done } = block.from.loaded ?? { tiles: [], done: false };
    const changed = isChanged(block);

    if (!changed || !done) ends.set(block.month, changed ? (tiles.at(-1) ?? null) : null);
  }

  // A selected photo may have gone to a month that shows none of its photos.
  for (const { month, from } of [...layout.blocks, ...layout.heldOut].filter(isChanged)) {
    for (const tile of from.loaded?.tiles ?? []) {
      if (photos.has(tile.id)) found.set(tile.id, { ...tile, month });
    }
  }

  return [...photos.values()].flatMap((photo) => {
    const now = found.get(photo.id);

    if (now !== undefined) {
      return now.month === photo.month && now.takenAt === photo.takenAt ? [] : [photo.id];
    }

    const end = ends.get(photo.month);
    const passed = end === undefined || (end !== null && isBefore(layout.order, photo, end));

    return passed ? [photo.id] : [];
  });
};

/**
 * Brings a selection up to date with the photos: those that are gone leave it, and a range that
 * waits for months takes its photos from those that are all loaded now. Gives the same selection
 * back when nothing changed.
 *
 * @param since - The layout it was last up to date with, whose unchanged months are not looked at.
 */
export const settleSelection = (
  selection: Selection,
  layout: ShownMonths,
  since: ShownMonths | null,
): Selection => {
  const { gathering, start } = selection;
  const gone = goneFrom(selection.photos, layout, since);
  const blocks = new Map(layout.blocks.map((block) => [block.month, block]));
  const due = [...(gathering?.waiting ?? [])].filter(([month]) => blocks.get(month)?.done ?? true);

  if (gone.length === 0 && due.length === 0) return selection;

  const photos = new Map(selection.photos);
  const range = new Set(selection.range);
  const waiting = new Map(gathering?.waiting);
  const leftOut = new Set([...(gathering?.leftOut ?? []), ...gone]);

  for (const id of gone) photos.delete(id);

  for (const [month, stretch] of due) {
    waiting.delete(month);

    for (const tile of tilesIn(blocks.get(month)?.tiles ?? [], stretch, layout.order)) {
      const { id } = tile;

      if (!leftOut.has(id)) {
        if (gathering?.latest === true && !photos.has(id)) range.add(id);

        photos.set(id, { ...tile, month });
      }
    }
  }

  return selectionOf(
    { photos, start, range },
    gathering === null || waiting.size === 0 ? null : { ...gathering, waiting, leftOut },
  );
};

/**
 * Selects every photo from the last one picked to `spot`, in place of the range before from the same
 * photo. A range that must load takes the place of one that is still loading, whose photos so far
 * stay. Selects `spot` alone when the last one picked is not selected any more.
 */
export const selectThrough = (selection: Selection, spot: Spot, layout: ShownMonths): Selection => {
  const settled = settleSelection(selection, layout, null);
  const { start, gathering } = settled;
  const end = pickedAt(layout, spot);

  if (end === null) return settled;

  if (start === null) return withPhoto(settled, end, true);

  const photos = new Map([...settled.photos].filter(([id]) => !settled.range.has(id)));
  const range = new Set<string>();
  const waiting = new Map<string, Stretch>();

  const add = (photo: Picked): void => {
    if (!photos.has(photo.id)) range.add(photo.id);

    photos.set(photo.id, photo);
  };

  const { order } = layout;
  const [first, last] = isBefore(order, start, end) ? [start, end] : [end, start];

  for (const { month, tiles, done } of layout.blocks) {
    if (!isMonthBefore(order, month, first.month) && !isMonthBefore(order, last.month, month)) {
      const after = month === first.month ? first : null;
      const before = month === last.month ? last : null;
      const seen = tilesIn(tiles, { after, before }, order);

      for (const tile of seen) add({ ...tile, month });

      const lowest = tiles.at(-1);

      // Loaded down to the range's end or past it, a month has no more to give.
      if (!done && (before === null || lowest === undefined || isBefore(order, lowest, before))) {
        const taken = seen.at(-1);

        waiting.set(month, { after: taken === undefined ? after : { ...taken, month }, before });
      }
    }
  }

  add(end);

  if (waiting.size === 0) {
    return selectionOf({ photos, start, range }, gathering?.latest === false ? gathering : null);
  }

  const loaded = layout.blocks.flatMap(({ tiles }) => tiles.map(({ id }) => id));
  const leftOut = new Set(loaded.filter((id) => !photos.has(id)));

  return selectionOf({ photos, start, range }, { waiting, leftOut, latest: true });
};

/** The tiles a loading range needs; none once it is whole. */
export const wantsOfSelection = (
  { gathering }: Selection,
  layout: ShownMonths,
): ReadonlyArray<Want> =>
  layout.blocks.flatMap(({ month, count, loaded }) =>
    gathering?.waiting.has(month) === true ? [{ month, count: Math.max(count, loaded + 1) }] : [],
  );

/** The selected photos as they are now, such as whether each is a favorite by now. */
export const asTheyAre = (
  { photos }: Selection,
  tiles: ReadonlyMap<string, MonthTiles>,
): ReadonlyArray<Tile> => {
  const now = new Map<string, Tile>();

  for (const month of new Set([...photos.values()].map((photo) => photo.month))) {
    for (const tile of tiles.get(month)?.tiles ?? []) now.set(tile.id, tile);
  }

  return [...photos.values()].map((photo) => now.get(photo.id) ?? photo);
};
