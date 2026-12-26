/**
 * Which photos are selected: one record of them, and at most one range that is still loading.
 *
 * A range is fixed when it is made. Of the photos loaded then, it takes the ones between its ends and
 * leaves out the others for good. The part of a month that was not loaded gives, once it is, the
 * photos dated between the two ends, whose dates are kept from when the person picked them. So
 * photos that arrive, leave, or change their date later never move a range, and an end that is gone
 * still ends it.
 *
 * What a person does with a selection may not be undone, so in doubt it holds too little.
 */
import type { TimelineLayout } from "./layout";
import type { Picked, Spot, Tile, Want } from "./tile";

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
 * The selected photos. Only a selection that is whole has `ids`, which is what an action takes: one
 * whose range is still loading has a part of its photos.
 */
export type Selection = Parts &
  (
    | { readonly gathering: null; readonly ids: ReadonlySet<string> }
    | { readonly gathering: PendingRange }
  );

const NO_IDS: ReadonlySet<string> = new Set();

/** A selection of these parts. Its start is one of its photos, or there is none. */
const selectionOf = (
  { photos, start, range }: Parts,
  gathering: PendingRange | null,
): Selection => {
  const from = start === null ? null : (photos.get(start.id) ?? null);
  const parts = { photos, start: from, range };

  return gathering === null
    ? { ...parts, gathering, ids: new Set(photos.keys()) }
    : { ...parts, gathering };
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

/** The loaded photos of a stretch. An end that is gone, or has another date, ends it by its date. */
const tilesIn = (tiles: ReadonlyArray<Tile>, { after, before }: Stretch): ReadonlyArray<Tile> => {
  const indexOf = (end: Picked | null): number =>
    tiles.findIndex(({ id, takenAt }) => id === end?.id && takenAt === end.takenAt);

  const [first, last] = [indexOf(after), indexOf(before)];

  return tiles
    .slice(first + 1, last === -1 ? undefined : last)
    .filter(
      ({ takenAt }) =>
        (first !== -1 || after === null || takenAt < after.takenAt) &&
        (last !== -1 || before === null || takenAt > before.takenAt),
    );
};

/** The photo at `spot` as it is now; null when it is not loaded. */
export const pickedAt = (layout: TimelineLayout, { month, id }: Spot): Picked | null => {
  const block = layout.blocks.find((each) => each.month === month);
  const tile = block?.tiles.find((each) => each.id === id);

  return tile === undefined ? null : { month, id, takenAt: tile.takenAt };
};

/**
 * The selected photos that are gone: another date or month has them now, or their month is all loaded
 * without them, or its loaded part goes past their date without them. One that is only not loaded
 * stays.
 *
 * @param since - A layout that none was gone from, whose unchanged months are not looked at.
 */
const goneFrom = (
  photos: Parts["photos"],
  layout: TimelineLayout,
  since: TimelineLayout | null,
): ReadonlyArray<string> => {
  const before = new Map(since?.blocks.map(({ month, from }) => [month, from.loaded]));
  /** The date the loaded part of each month goes down to. */
  const ends = new Map<string, number>();
  const found = new Map<string, Picked>();

  for (const { month, from } of layout.blocks) {
    const { tiles, done } = from.loaded ?? { tiles: [], done: false };
    const changed = before.get(month) !== from.loaded;
    const last = changed ? tiles.at(-1)?.takenAt : undefined;

    ends.set(
      month,
      changed && done ? Number.NEGATIVE_INFINITY : (last ?? Number.POSITIVE_INFINITY),
    );

    for (const { id, takenAt } of changed ? tiles : []) {
      if (photos.has(id)) found.set(id, { month, id, takenAt });
    }
  }

  return [...photos.values()].flatMap(({ month, id, takenAt }) => {
    const now = found.get(id);
    const end = ends.get(month) ?? Number.NEGATIVE_INFINITY;
    const gone = now === undefined ? end < takenAt : now.month !== month || now.takenAt !== takenAt;

    return gone ? [id] : [];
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
  layout: TimelineLayout,
  since: TimelineLayout | null,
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

    for (const { id, takenAt } of tilesIn(blocks.get(month)?.tiles ?? [], stretch)) {
      if (!leftOut.has(id)) {
        if (gathering?.latest === true && !photos.has(id)) range.add(id);

        photos.set(id, { month, id, takenAt });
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
export const selectThrough = (
  selection: Selection,
  spot: Spot,
  layout: TimelineLayout,
): Selection => {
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

  const beside = layout.blocks.find(({ month }) => month === end.month)?.tiles ?? [];
  const startAt = beside.findIndex(({ id }) => id === start.id);

  // A start that is not loaded is older than all of its month that is.
  const startIsNewer =
    start.month === end.month
      ? startAt !== -1 && startAt < beside.findIndex(({ id }) => id === end.id)
      : start.month > end.month;

  const [newer, older] = startIsNewer ? [start, end] : [end, start];

  for (const { month, tiles, done } of layout.blocks) {
    if (month <= newer.month && month >= older.month) {
      const after = month === newer.month ? newer : null;
      const before = month === older.month ? older : null;
      const seen = tilesIn(tiles, { after, before });

      for (const { id, takenAt } of seen) add({ month, id, takenAt });

      if (!done && !tiles.some(({ id }) => id === before?.id)) {
        const last = seen.at(-1);

        waiting.set(month, {
          after: last === undefined ? after : { month, id: last.id, takenAt: last.takenAt },
          before,
        });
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
  layout: TimelineLayout,
): ReadonlyArray<Want> =>
  layout.blocks.flatMap(({ month, count, loaded }) =>
    gathering?.waiting.has(month) === true ? [{ month, count: Math.max(count, loaded + 1) }] : [],
  );
