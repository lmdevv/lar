/** Made-up photo collections for the timeline's property tests. */
import * as fc from "fast-check";

import { editCollection } from "../harness/edits";
import type { Edit, LiveCollection } from "../harness/edits";
import type { MonthBucket, MonthTiles, Order, Tile } from "./tile";

const MONTH_MS = 28 * 86_400_000;

/** One month of a collection: all its tiles, in the collection's order. */
export interface WholeMonth {
  readonly month: string;
  readonly tiles: ReadonlyArray<Tile>;
}

/** A ready photo. */
export const photo = (over: Partial<Tile> & Pick<Tile, "id">): Tile => ({
  takenAt: Date.UTC(2024, 6, 3, 14, 5),
  tie: over.id,
  inVault: true,
  lent: false,
  goesAt: null,
  kind: "photo",
  width: 4032,
  height: 3024,
  durationMs: null,
  live: false,
  blur: null,
  favorite: false,
  state: "ready",
  thumb: { photoId: over.id, version: "1", rendition: "thumb", seal: "seal" },
  preview: null,
  ...over,
});

const monthName = (index: number): string =>
  new Date(Date.UTC(2026, 11 - index, 1)).toISOString().slice(0, 7);

const side = fc.integer({ min: 0, max: 9000 });

/** How far into a month a photo is: any moment, or one of a few that many photos share. */
const intoMonth = fc.oneof(
  fc.integer({ min: 0, max: MONTH_MS - 1 }),
  fc.integer({ min: 0, max: 2 }).map((at) => at * 86_400_000),
);

const monthOf = (index: number): fc.Arbitrary<WholeMonth> =>
  fc
    .array(fc.record({ into: intoMonth, width: side, height: side }), {
      minLength: 1,
      maxLength: 60,
    })
    .map((shots) => {
      const month = monthName(index);

      return {
        month,
        tiles: shots
          .toSorted((one, other) => other.into - one.into)
          .map(({ into, width, height }, at) =>
            photo({
              id: `${month}-${at}`,
              // No other photo has it, so two that come to have one date still have an order.
              tie: `${99 - at} ${month}`,
              takenAt: Date.parse(`${month}-01T00:00:00Z`) + into,
              width,
              height,
            }),
          ),
      };
    });

/** Any collection of a few months, some photos of which have no known size. */
export const collection: fc.Arbitrary<ReadonlyArray<WholeMonth>> = fc
  .integer({ min: 1, max: 8 })
  .chain((months) => fc.tuple(...Array.from({ length: months }, (_, index) => monthOf(index))));

/** Either order a list goes in. */
export const anyOrder = fc.constantFrom<Order>("newest", "oldest");

/** A collection of {@link collection} as a list in `order` has it. */
export const inOrder = (
  whole: ReadonlyArray<WholeMonth>,
  order: Order,
): ReadonlyArray<WholeMonth> =>
  order === "newest"
    ? whole
    : whole.map(({ month, tiles }) => ({ month, tiles: tiles.toReversed() })).toReversed();

/** Any width a page has, from a small phone to a wide screen. */
export const pageWidth = fc.integer({ min: 320, max: 2600 });

/** The collection's month counts. */
export const bucketsOf = (months: ReadonlyArray<WholeMonth>): ReadonlyArray<MonthBucket> =>
  months.map(({ month, tiles }) => ({ month, count: tiles.length }));

/** The first `count` tiles of a month, as loaded. */
export const loadedPart = ({ tiles }: WholeMonth, count: number): MonthTiles => ({
  tiles: tiles.slice(0, count),
  done: count >= tiles.length,
});

/** The collection with a share of each month loaded; a month with no share is not loaded at all. */
export const loadedShares = (
  months: ReadonlyArray<WholeMonth>,
  shares: ReadonlyArray<number>,
): ReadonlyMap<string, MonthTiles> =>
  new Map(
    months.flatMap((whole, index) => {
      const count = Math.round((shares[index] ?? 0) * whole.tiles.length);

      return count === 0 ? [] : [[whole.month, loadedPart(whole, count)] as const];
    }),
  );

/** A share from 0 to 1, each as likely; `fc.double` draws nearly all of them next to 0. */
export const share = fc.integer({ min: 0, max: 1000 }).map((parts) => parts / 1000);

/** A share below 1, to pick one of a list with. */
export const portion = fc.integer({ min: 0, max: 999 }).map((parts) => parts / 1000);

/** How much of each month is loaded: none, some, or all. */
export const shares = fc.array(fc.oneof(fc.constant(0), fc.constant(1), share), {
  minLength: 8,
  maxLength: 8,
});

/** A collection as other devices change it, and the app loads and unloads it. */
export interface World extends LiveCollection {
  /** The whole of a month as it is now. */
  readonly whole: (month: string) => ReadonlyArray<Tile>;
}

const worldOf = (live: LiveCollection, made: ReadonlyMap<string, ReadonlyArray<Tile>>): World => ({
  ...live,
  whole: (month) => live.edited.get(month) ?? made.get(month) ?? [],
});

/** The world of a collection in `order`, with a share of each month loaded. */
export const worldFrom = (
  months: ReadonlyArray<WholeMonth>,
  loaded: ReadonlyArray<number>,
  order: Order = "newest",
): World =>
  worldOf(
    { order, months: bucketsOf(months), tiles: loadedShares(months, loaded), edited: new Map() },
    new Map(months.map(({ month, tiles }) => [month, tiles])),
  );

/** The world after `edits`. */
export const edited = (world: World, edits: ReadonlyArray<Edit>): World => {
  const live = editCollection(world, world.whole, edits);

  return { ...live, whole: (month) => live.edited.get(month) ?? world.whole(month) };
};

/** The world with a month loaded, up to `count` of its photos. */
export const loadedTo = (world: World, month: string, count: number): World => {
  const tiles = world.whole(month);

  return {
    ...world,
    tiles: new Map(world.tiles).set(month, {
      tiles: tiles.slice(0, count),
      done: count >= tiles.length,
    }),
  };
};

/** The world with every photo loaded. */
export const loadedWhole = (world: World): World =>
  world.months.reduce((last, { month }) => loadedTo(last, month, Number.POSITIVE_INFINITY), world);

/** Something that happens to a world, with shares that say to which of its photos. */
export interface Happening {
  readonly kind: Edit["kind"] | "load";
  readonly at: number;
  readonly to: number;
}

/** What other devices and the app's own loading do while a person looks at the timeline. */
export const happenings = fc.array(
  fc.record({
    kind: fc.constantFrom("add", "remove", "redate", "swap", "unload", "load", "load"),
    at: portion,
    to: portion,
  }),
  { minLength: 1, maxLength: 14 },
);

/** A photo and its month. */
interface PlacedPhoto {
  readonly month: string;
  readonly tile: Tile;
}

/** Every photo of a world, loaded or not, in order. */
export const photosOf = (world: World): ReadonlyArray<PlacedPhoto> =>
  world.months.flatMap(({ month }) => world.whole(month).map((tile) => ({ month, tile })));

/** The one of `items` a share of the way through them. */
export const pickFrom = <Item>(items: ReadonlyArray<Item>, at: number): Item | undefined =>
  items[Math.floor(at * items.length)];

const FIRST_DAY = Date.UTC(2026, 3, 1);

const LAST_DAY = Date.UTC(2026, 11, 28);

/** The world after `happening`, the `index`th; the same one when there is no photo for it. */
export const after = (world: World, { kind, at, to }: Happening, index: number): World => {
  const all = photosOf(world);
  const one = pickFrom(all, at);

  if (one === undefined) return world;

  const { month, tile } = one;
  const { id } = tile;

  if (kind === "load") {
    return loadedTo(world, month, Math.ceil(to * 1.5 * world.whole(month).length));
  }

  if (kind === "unload") return edited(world, [{ kind, month }]);

  if (kind === "remove") return edited(world, [{ kind, month, id }]);

  if (kind === "swap") {
    return edited(world, [
      { kind, month, one: id, other: pickFrom(world.whole(month), to)?.id ?? id },
    ]);
  }

  // Half of the new dates are near the photo's own, where a person is likely to see them.
  const far = Math.round(FIRST_DAY + to * (LAST_DAY - FIRST_DAY));
  const takenAt = to < 0.5 ? tile.takenAt + Math.round((to - 0.25) * 86_400_000) : far;

  if (kind === "redate") return edited(world, [{ kind, month, id, takenAt }]);

  return edited(world, [{ kind, tile: photo({ id: `new-${index}`, takenAt }) }]);
};
