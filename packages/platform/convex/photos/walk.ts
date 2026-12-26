import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { CountedShelf } from "./life";
import { monthOf, monthRange } from "./months";
import type { MonthRange } from "./months";
import type { PlaceId } from "./write";

/** Where a walk of a place stands: the last photo it passed, as `by_place_shelf_taken` orders it. */
export interface Passed {
  readonly shelf: CountedShelf;
  readonly takenAt: number;
  readonly tie: string;
}

/** The dates of the month `takenAt` files under. */
const monthAround = (takenAt: number): MonthRange => {
  const month = monthOf(takenAt);
  const range = monthRange(month);

  if (range === null) throw new Error(`No dates for the month ${month}`);

  return range;
};

/** Up to `count` photos of the month `passed` is in, after it: at most two index ranges. */
const restOfMonth = async (
  db: DatabaseReader,
  place: PlaceId,
  { shelf, takenAt, tie }: Passed,
  count: number,
): Promise<ReadonlyArray<Doc<"photos">>> => {
  const same = await db
    .query("photos")
    .withIndex("by_place_shelf_taken", (q) =>
      q.eq("place", place).eq("shelf", shelf).eq("takenAt", takenAt).gt("tie", tie),
    )
    .take(count);

  if (same.length === count) return same;

  const { to } = monthAround(takenAt);

  const later = await db
    .query("photos")
    .withIndex("by_place_shelf_taken", (q) =>
      q.eq("place", place).eq("shelf", shelf).gt("takenAt", takenAt).lt("takenAt", to),
    )
    .take(count - same.length);

  return [...same, ...later];
};

/** Up to `count` months of a place after the one `passed` is in, or from its first. */
const monthsAfter = async (
  db: DatabaseReader,
  place: PlaceId,
  passed: Passed | null,
  count: number,
): Promise<ReadonlyArray<Doc<"photoMonths">>> => {
  if (passed === null) {
    return db
      .query("photoMonths")
      .withIndex("by_place_shelf_month", (q) => q.eq("place", place))
      .take(count);
  }

  const { shelf, takenAt } = passed;

  const onShelf = await db
    .query("photoMonths")
    .withIndex("by_place_shelf_month", (q) =>
      q.eq("place", place).eq("shelf", shelf).gt("month", monthOf(takenAt)),
    )
    .take(count);

  if (onShelf.length === count) return onShelf;

  const onLater = await db
    .query("photoMonths")
    .withIndex("by_place_shelf_month", (q) => q.eq("place", place).gt("shelf", shelf))
    .take(count - onShelf.length);

  return [...onShelf, ...onLater];
};

/**
 * Up to `count` photos of a place after `passed`, or from its first, in the order of
 * `by_place_shelf_taken`: fewer only when no other photo on a shelf is left. Photos being purged are
 * on no shelf, and are not among them.
 *
 * Convex's SQLite walks every photo from the start of a range to its end, whatever the read takes
 * of them, so a walk of a whole place by one range costs its photos squared. This reads one range a
 * month, which the month counts bound, and fills one call from as many months as it takes: at most
 * `count` of them.
 */
export const photosAfter = async (
  db: DatabaseReader,
  place: PlaceId,
  passed: Passed | null,
  count: number,
): Promise<ReadonlyArray<Doc<"photos">>> => {
  const rest = passed === null ? [] : await restOfMonth(db, place, passed, count);
  const room = count - rest.length;

  if (room === 0) return rest;

  const months = await monthsAfter(db, place, passed, room);

  let left = room;

  const reads = months.flatMap(({ shelf, month, count: held }) => {
    const wanted = left;
    const range = monthRange(month);

    if (range === null) throw new Error(`${place} counts photos in no month: ${month}`);

    left -= held;

    return wanted <= 0 ? [] : [{ shelf, range, wanted }];
  });

  const found = await Promise.all(
    reads.map(async ({ shelf, range, wanted }) =>
      db
        .query("photos")
        .withIndex("by_place_shelf_taken", (q) =>
          q
            .eq("place", place)
            .eq("shelf", shelf)
            .gte("takenAt", range.from)
            .lt("takenAt", range.to),
        )
        .take(wanted),
    ),
  );

  return [...rest, ...found.flat()];
};

/**
 * Up to `count` photos of a place that is being deleted whole, from its first: those on a shelf,
 * and once none is, those earlier batches left `purging`. None means the place is empty.
 */
export const photosLeft = async (
  db: DatabaseReader,
  place: PlaceId,
  count: number,
): Promise<ReadonlyArray<Doc<"photos">>> => {
  const shelved = await photosAfter(db, place, null, count);

  return shelved.length > 0
    ? shelved
    : db
        .query("photos")
        .withIndex("by_place_shelf_taken", (q) => q.eq("place", place))
        .take(count);
};
