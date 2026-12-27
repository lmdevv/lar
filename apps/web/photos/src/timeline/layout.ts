/**
 * Where every photo of the timeline goes, as a pure function of the photos and the width. Months
 * stack in the list's order. A month whose tiles are loaded has exact rows; one whose tiles are
 * not has an estimated height, and a month loaded in part has exact rows for the loaded part and an
 * estimate for the rest. Rows never change as more of their month arrives. All sizes are whole
 * pixels, so rows meet without hairlines.
 *
 * Known limit: Chromium makes no page taller than 33,554,432 pixels, and the timeline is as tall as
 * its photos. A phone 412 pixels wide gets there at about 710,000 photos, and a window 1440 wide at
 * about 870,000. The oldest photos past that can't be scrolled to.
 */
import { dayOf } from "./dates";
import { isBefore } from "./tile";
import type { MonthBucket, MonthTiles, Order, Tile } from "./tile";

/** The sizes rows are built from. */
export interface Metrics {
  /** The height rows aim for; each is stretched or shrunk a little to fill the width. */
  readonly rowHeight: number;
  readonly gap: number;
  /** The room over a row that starts a day, for its date. */
  readonly dayHeight: number;
  /** The room over a month's first row, for its heading. */
  readonly monthHeight: number;
}

const PHONE: Metrics = { rowHeight: 124, gap: 2, dayHeight: 32, monthHeight: 56 };

const WIDE: Metrics = { rowHeight: 208, gap: 4, dayHeight: 36, monthHeight: 72 };

const WIDE_FROM = 640;

/** The sizes for a timeline `width` pixels wide. */
const metricsFor = (width: number): Metrics => (width < WIDE_FROM ? PHONE : WIDE);

/** A photo's place across its row. */
interface Box {
  readonly left: number;
  readonly width: number;
}

/** A day that starts in a row, over the photos of that row it covers. */
interface DayStart extends Box {
  readonly day: number;
}

/** One row of photos, placed from the top of its month. */
export interface Row {
  /** Where the row starts, its dates included. */
  readonly top: number;
  /** Where its photos start. */
  readonly photoTop: number;
  /** Its photos' height. */
  readonly height: number;
  /** The index in the month of its first photo. */
  readonly first: number;
  readonly boxes: ReadonlyArray<Box>;
  readonly days: ReadonlyArray<DayStart>;
}

/** One month of the timeline. */
export interface Block {
  readonly month: string;
  /** The photos in the month: the loaded ones once all are, else the bucket's count. */
  readonly count: number;
  readonly top: number;
  readonly height: number;
  readonly rows: ReadonlyArray<Row>;
  /** Where the exact rows end and the estimate begins, from the top of the month. */
  readonly rowsEnd: number;
  readonly tiles: ReadonlyArray<Tile>;
  /** Whether every photo of the month is in a row. */
  readonly done: boolean;
  /** How many of its photos are loaded, those kept out of `tiles` too. */
  readonly loaded: number;
  /** The loaded tiles and count the rows were built from, to tell an unchanged month. */
  readonly from: { readonly loaded: MonthTiles | undefined; readonly count: number };
}

/** The whole timeline. */
export interface TimelineLayout {
  readonly order: Order;
  readonly width: number;
  readonly height: number;
  readonly metrics: Metrics;
  readonly blocks: ReadonlyArray<Block>;
  /** Every photo in it. */
  readonly count: number;
  /**
   * Months that take no room because all their photos are gone but some that arrived while the
   * person is selecting, which stay out until that ends.
   */
  readonly heldOut: ReadonlyArray<Block>;
}

const NARROWEST = 0.5;

const WIDEST = 3;

/** The most a month's last row stretches to fill the width; a shorter one stays ragged. */
const LAST_ROW_STRETCH = 1.4;

/** A photo's shape in the grid. Very tall and very wide ones are cropped to fit a row. */
const aspectOf = (tile: Tile): number =>
  tile.width > 0 && tile.height > 0
    ? Math.min(WIDEST, Math.max(NARROWEST, tile.width / tile.height))
    : 1;

/** Places photos side by side at `scale` pixels per unit of aspect, `gap` apart. */
const placeAcross = (
  aspects: ReadonlyArray<number>,
  scale: number,
  gap: number,
): ReadonlyArray<Box> => {
  let aspectSum = 0;

  return aspects.map((aspect, index) => {
    const start = Math.round(aspectSum * scale);

    aspectSum += aspect;

    return { left: start + index * gap, width: Math.round(aspectSum * scale) - start };
  });
};

/** The days that start among a row's photos, each as wide as its photos in the row. */
const dayStarts = (
  tiles: ReadonlyArray<Tile>,
  first: number,
  boxes: ReadonlyArray<Box>,
): ReadonlyArray<DayStart> => {
  const starts: Array<DayStart> = [];
  const ahead = tiles[first - 1];
  let current = ahead === undefined ? null : dayOf(ahead.takenAt);

  for (const [index, box] of boxes.entries()) {
    const tile = tiles[first + index];

    if (tile === undefined) break;

    const day = dayOf(tile.takenAt);
    const last = starts.at(-1);

    if (day !== current) starts.push({ day, left: box.left, width: box.width });
    else if (last !== undefined) {
      starts[starts.length - 1] = { ...last, width: box.left + box.width - last.left };
    }

    current = day;
  }

  return starts;
};

interface Rows {
  readonly rows: ReadonlyArray<Row>;
  readonly end: number;
}

/**
 * Fills rows from the first photo on. A row closes at the photo that brings its height nearest to
 * the one rows aim for, which takes only the photos up to the next one, so photos loaded later
 * never move the rows before them. The last photos wait for the rest of the month before they get a
 * row.
 */
const fillRows = (loaded: MonthTiles, width: number, metrics: Metrics): Rows => {
  const { tiles, done } = loaded;
  const { rowHeight, gap, dayHeight, monthHeight } = metrics;
  const rows: Array<Row> = [];
  let top = monthHeight;
  let aspects: Array<number> = [];
  let aspectSum = 0;

  const heightOf = (count: number, sum: number): number => (width - gap * (count - 1)) / sum;

  const close = (first: number, fitted: boolean): void => {
    const height = fitted ? Math.round(heightOf(aspects.length, aspectSum)) : rowHeight;
    const scale = fitted ? (width - gap * (aspects.length - 1)) / aspectSum : rowHeight;
    const boxes = placeAcross(aspects, scale, gap);
    const days = dayStarts(tiles, first, boxes);
    const photoTop = top + (days.length === 0 ? 0 : dayHeight);

    rows.push({ top, photoTop, height, first, boxes, days });
    top = photoTop + height + gap;
    aspects = [];
    aspectSum = 0;
  };

  for (const [index, tile] of tiles.entries()) {
    const aspect = aspectOf(tile);

    if (aspects.length > 0 && heightOf(aspects.length + 1, aspectSum + aspect) <= rowHeight) {
      const without = heightOf(aspects.length, aspectSum) / rowHeight;
      const withIt = rowHeight / heightOf(aspects.length + 1, aspectSum + aspect);

      if (without < withIt) close(index - aspects.length, true);
    }

    aspects.push(aspect);
    aspectSum += aspect;

    if (heightOf(aspects.length, aspectSum) <= rowHeight) close(index + 1 - aspects.length, true);
  }

  if (done && aspects.length > 0) {
    close(
      tiles.length - aspects.length,
      heightOf(aspects.length, aspectSum) <= rowHeight * LAST_ROW_STRETCH,
    );
  }

  return { rows, end: top };
};

/** A photo's usual shape: phones' 4:3 pictures, about a quarter of them upright. */
const USUAL_ASPECT = 1.2;

/** How many photos a day with any usually holds. */
const USUAL_DAY = 6;

/** The days of a month people usually take photos on, at most. */
const MOST_DAYS = 28;

/**
 * The height `count` photos of a month that holds `total` will take, before their shapes and days
 * are known: full rows of usual photos, and a date over the rows its days are likely to start in.
 */
const estimateHeight = (count: number, total: number, width: number, metrics: Metrics): number => {
  if (count <= 0) return 0;

  const { rowHeight, gap, dayHeight } = metrics;
  const across = Math.max(1, (width + gap) / (USUAL_ASPECT * rowHeight + gap));
  const rows = Math.ceil(count / across);
  const days = Math.max(1, Math.min(MOST_DAYS, total / USUAL_DAY) * (count / total));
  const dated = rows * (1 - (1 - 1 / rows) ** days);

  return Math.round(rows * (rowHeight + gap) + dated * dayHeight);
};

const NOTHING_LOADED: MonthTiles = { tiles: [], done: false };

/**
 * A month's loaded tiles without those that arrived in the part of it that `shown` was built from.
 * The rest of a month loads after that part.
 */
const withoutArrivals = (loaded: MonthTiles, shown: Block, order: Order): MonthTiles => {
  const were = new Set(shown.tiles.map(({ id }) => id));
  const part = shown.from.loaded ?? NOTHING_LOADED;
  const last = part.tiles.at(-1);

  return {
    ...loaded,
    tiles: loaded.tiles.filter(
      (tile) =>
        were.has(tile.id) || (!part.done && (last === undefined || isBefore(order, last, tile))),
    ),
  };
};

const layoutMonth = (
  bucket: MonthBucket,
  loaded: MonthTiles | undefined,
  width: number,
  metrics: Metrics,
  shown: Block | undefined,
  order: Order,
): Omit<Block, "top"> => {
  const all = loaded ?? NOTHING_LOADED;
  const { tiles, done } = shown === undefined ? all : withoutArrivals(all, shown, order);
  const { rows, end } = fillRows({ tiles, done }, width, metrics);
  const out = all.tiles.length - tiles.length;
  const last = rows.at(-1);
  const placed = last === undefined ? 0 : last.first + last.boxes.length;
  const count = done ? tiles.length : Math.max(bucket.count - out, tiles.length);

  return {
    month: bucket.month,
    count,
    height: end + estimateHeight(count - placed, count, width, metrics),
    rows,
    rowsEnd: end,
    tiles,
    done,
    loaded: all.tiles.length,
    from: { loaded, count: bucket.count },
  };
};

/** What a timeline is laid out from. */
export interface TimelineInput {
  /** The months in `order`, each once. */
  readonly months: ReadonlyArray<MonthBucket>;
  /** The loaded tiles by month. A month's entry is replaced, never changed, when its tiles change. */
  readonly tiles: ReadonlyMap<string, MonthTiles>;
  /** The whole pixels across, more than 0. */
  readonly width: number;
  /**
   * Whether the person is selecting photos. Those that arrive in the loaded part of a month then
   * stay out until this ends, so none on the page makes way for them.
   */
  readonly picking?: boolean;
  /** The order of the months and of their tiles; the newest first unless it says otherwise. */
  readonly order?: Order;
}

/**
 * Lays the timeline out. Give it the layout before, and it keeps every month that did not change.
 */
export const layoutTimeline = (
  { months, tiles, width, picking = false, order = "newest" }: TimelineInput,
  previous: TimelineLayout | null = null,
): TimelineLayout => {
  const metrics = metricsFor(width);

  const before = new Map(
    [...(previous?.blocks ?? []), ...(previous?.heldOut ?? [])].map((block) => [
      block.month,
      block,
    ]),
  );

  const blocks: Array<Block> = [];
  const heldOut: Array<Block> = [];
  let top = 0;
  let count = 0;

  for (const bucket of months) {
    const loaded = tiles.get(bucket.month);
    const had = before.get(bucket.month);

    const same =
      had !== undefined &&
      previous?.width === width &&
      had.from.loaded === loaded &&
      had.from.count === bucket.count &&
      (picking || had.tiles.length === had.loaded);

    const block = same
      ? had
      : layoutMonth(bucket, loaded, width, metrics, picking ? had : undefined, order);

    if (block.count > 0) {
      blocks.push({ ...block, top });
      top += block.height;
      count += block.count;
    } else if (block.loaded > 0) heldOut.push({ ...block, top });
  }

  return { order, width, height: top, metrics, blocks, count, heldOut };
};
