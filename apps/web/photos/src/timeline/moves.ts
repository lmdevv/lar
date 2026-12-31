/** Where the arrow keys take a person from one photo to the next. */
import { isMonthBefore } from "@lar-media/photos-core/tile";
import type { Spot } from "@lar-media/photos-core/tile";

import type { Block, Row, TimelineLayout } from "./layout";
import { findTile } from "./viewport";

/** An arrow key's direction. */
export type Direction = "left" | "right" | "up" | "down";

const spotAt = (block: Block, index: number): Spot | null => {
  const tile = block.tiles[index];

  return tile === undefined ? null : { month: block.month, id: tile.id };
};

/** The photo of `row` nearest across to `center`. */
const nearestIn = (block: Block, row: Row, center: number): Spot | null => {
  let nearest = 0;
  let distance = Number.POSITIVE_INFINITY;

  for (const [index, box] of row.boxes.entries()) {
    const away = Math.abs(box.left + box.width / 2 - center);

    if (away < distance) {
      nearest = index;
      distance = away;
    }
  }

  return spotAt(block, row.first + nearest);
};

/**
 * The photo one step from `from`: the next one either way, or the nearest in the row above or below.
 * Null at either end of the timeline, and where the next photo is not loaded.
 */
export const stepFrom = (layout: TimelineLayout, from: Spot, direction: Direction): Spot | null => {
  const found = findTile(layout, from);

  if (found === null) return null;

  const { block, blockIndex, row, rowIndex, index } = found;
  const back = direction === "left" || direction === "up";
  const beside = layout.blocks[blockIndex + (back ? -1 : 1)];
  // A month above that is loaded in part ends in photos that are not loaded, not in its last row.
  const reachable = beside === undefined || (back && !beside.done) ? undefined : beside;

  if (direction === "left" || direction === "right") {
    const next = index + (back ? -1 : 1);
    const last = block.rows.at(-1);
    const placed = last === undefined ? 0 : last.first + last.boxes.length;

    if (next >= 0 && next < placed) return spotAt(block, next);

    if (reachable === undefined || (!back && !block.done)) return null;

    return spotAt(reachable, back ? reachable.tiles.length - 1 : 0);
  }

  const box = row.boxes[index - row.first];
  const center = box === undefined ? 0 : box.left + box.width / 2;
  const next = block.rows[rowIndex + (back ? -1 : 1)];

  if (next !== undefined) return nearestIn(block, next, center);

  if (reachable === undefined || (!back && !block.done)) return null;

  const nearest = reachable.rows.at(back ? -1 : 0);

  return nearest === undefined ? null : nearestIn(reachable, nearest, center);
};

/** The loaded photo next to a month that has none: the first after it, else the last before it. */
const besideMonth = (layout: TimelineLayout, month: string): Spot | null => {
  const { blocks, order } = layout;
  const at = blocks.findIndex((block) => isMonthBefore(order, month, block.month));
  const below = blocks[at];
  const above = blocks.at(at === -1 ? -1 : at - 1);
  const next = below === undefined ? null : spotAt(below, 0);

  if (next !== null) return next;

  return above === undefined || !isMonthBefore(order, above.month, month) || !above.done
    ? null
    : spotAt(above, above.tiles.length - 1);
};

/** The photo at `spot`, in whichever month its date has it now; null when it is not loaded. */
const whereabouts = (layout: TimelineLayout, { month, id }: Spot): Spot | null => {
  const holds = (block: Block): boolean => block.tiles.some((tile) => tile.id === id);

  const block =
    layout.blocks.find((each) => each.month === month && holds(each)) ??
    layout.blocks.find((each) => holds(each));

  return block === undefined ? null : { month: block.month, id };
};

/**
 * Where a person who was on the photo at `spot` is now: on it, wherever its date has it, or on the
 * one that takes its place once it is gone: the next one of its month still there, else the one
 * before it, else the nearest of the months beside it. Null while the photo may only be waiting to
 * load, and where nothing near it is loaded.
 *
 * @param before - A layout that held the photo.
 */
export const followPhoto = (
  before: TimelineLayout,
  now: TimelineLayout,
  spot: Spot,
): Spot | null => {
  const found = whereabouts(now, spot);

  if (found !== null) return found;

  const { month, id } = spot;
  const held = before.blocks.find((block) => block.month === month)?.tiles ?? [];
  const at = held.findIndex((tile) => tile.id === id);
  const block = now.blocks.find((each) => each.month === month);
  const there = new Set(block?.tiles.map((tile) => tile.id));
  const next = held.slice(at + 1).find((tile) => there.has(tile.id));

  if (next !== undefined) return { month, id: next.id };

  if (block === undefined) return besideMonth(now, month);

  if (!block.done) return null;

  const last = held.slice(0, Math.max(0, at)).findLast((tile) => there.has(tile.id));

  return last === undefined ? spotAt(block, 0) : { month, id: last.id };
};
