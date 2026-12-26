import { register } from "../../commands/photos/timeline";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { mergeSources, mergedPage, positionOf } from "../core/lib/merged";
import type { MergedList, Ranges } from "../core/lib/merged";
import { pageRows } from "../core/lib/paginate";
import { reachOf } from "../core/permissions/grants";
import { callBudget, times } from "../movies/reads";
import { listedPlaces } from "./access";
import type { BrowsedShelf } from "./access";
import { TABLE_BYTES, monthsUntil } from "./fit";
import { monthRange } from "./months";
import type { MonthRange } from "./months";
import { TILE_READS, tileFor } from "./present";
import { goesAt, trashClockOf } from "./trashClock";
import { trashStateOf } from "./write";
import type { PlaceId } from "./write";

/** The most photos one page holds. */
const PAGE_MAX = 200;

/** Every date a photo can have, for a list of no one month. */
const EVER: MonthRange = { from: -Infinity, to: Infinity };

/** Photos by the date they were taken, newest first, of the dates in `range`. */
const byDate = (range: MonthRange): MergedList<Doc<"photos">, number> => ({
  order: "desc",
  key: (photo) => photo.takenAt,
  keyFrom: (text) => {
    const takenAt = text === "" ? Number.NaN : Number(text);

    return Number.isSafeInteger(takenAt) && takenAt >= range.from && takenAt < range.to
      ? takenAt
      : null;
  },
  rowBytes: TABLE_BYTES.photos,
});

/** One place's shelf in that order, through its own index. */
const onShelf = (
  db: DatabaseReader,
  place: PlaceId,
  shelf: BrowsedShelf,
  range: MonthRange,
): Ranges<Doc<"photos">, number> => ({
  atKey: async (takenAt, tie, count) =>
    db
      .query("photos")
      .withIndex("by_place_shelf_taken", (q) =>
        q.eq("place", place).eq("shelf", shelf).eq("takenAt", takenAt).lt("tie", tie),
      )
      .order("desc")
      .take(count),
  pastKey: async (takenAt, count) =>
    db
      .query("photos")
      .withIndex("by_place_shelf_taken", (q) =>
        q
          .eq("place", place)
          .eq("shelf", shelf)
          .gte("takenAt", range.from)
          .lt("takenAt", takenAt ?? range.to),
      )
      .order("desc")
      .take(count),
});

export const { months, page } = register({
  /**
   * Adds up each place's own counts. A place has at most a row for each month since 1900, so 16 of
   * them read under 25,000 rows.
   */
  months: async (ctx, { shelf = "timeline", place }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const places = await listedPlaces(ctx.db, reach, callBudget(reach), shelf, place);
    const most = monthsUntil(Date.now());

    const rows = await Promise.all(
      places.map(async (id) =>
        ctx.db
          .query("photoMonths")
          .withIndex("by_place_shelf_month", (q) => q.eq("place", id).eq("shelf", shelf))
          .take(most),
      ),
    );

    const counts = new Map<string, number>();

    for (const { month, count } of rows.flat()) {
      counts.set(month, (counts.get(month) ?? 0) + count);
    }

    return [...counts]
      .map(([month, count]) => ({ month, count }))
      .toSorted((one, other) => (one.month < other.month ? 1 : -1));
  },
  /**
   * Merges the caller's places on the contract of `core/lib/merged.ts`: each page starts strictly
   * after its cursor in every place, and a page reloaded to its `endCursor` holds every photo up to
   * it or asks to be split. The call reserves what showing each photo reads.
   *
   * Convex's SQLite walks every photo between the cursor and the end of the range, whatever the
   * page takes of them, so a page of one month costs that month and a page of every date costs
   * what is left of the shelf. A client scrolling a large vault pages month by month.
   */
  page: async (ctx, { shelf = "timeline", place, month, paginationOpts }, caller) => {
    const range =
      month === undefined
        ? EVER
        : (monthRange(month) ??
          fail("invalid_args", "Name a month as its year and month: 2024-07"));

    const list = byDate(range);
    const after = positionOf(list, paginationOpts.cursor);
    const through = positionOf(list, paginationOpts.endCursor);
    const reach = await reachOf(ctx.db, caller);
    const budget = callBudget(reach);
    const places = await listedPlaces(ctx.db, reach, budget, shelf, place);

    const rows =
      through === null ? Math.min(pageRows(paginationOpts.numItems), PAGE_MAX) : PAGE_MAX;

    budget.take(times(TILE_READS, rows));

    const went = await mergeSources(
      { list, budget, through, rows },
      places.map((id) => onShelf(ctx.db, id, shelf, range)),
      after,
    );

    // At most 16 places take a small part of the budget to find, so one read of each always fits.
    if (went === null) throw new Error("The timeline could not pay for one read of each place");

    // Only the caller's own vault has a trash, so its photos are all of one.
    const [vaultId = null] = places.map((id) => ctx.db.normalizeId("photoVaults", id));
    const vault = shelf === "trash" && vaultId !== null ? await ctx.db.get(vaultId) : null;
    const clock = vault === null ? null : trashClockOf(await trashStateOf(ctx.db), vault);

    const tiles = await Promise.all(
      went.rows.map(async (photo) => ({
        ...(await tileFor(ctx.db, caller, { photo, sight: "place" })),
        goesAt: clock !== null && photo.shelf === "trash" ? goesAt(clock, photo.trashedAt) : null,
      })),
    );

    return { ...mergedPage(list, went, went.rows, after, through), page: tiles };
  },
});
