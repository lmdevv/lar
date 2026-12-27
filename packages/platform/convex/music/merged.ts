import type { PaginationOptions, PaginationResult } from "convex/server";

import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { mergeSources, mergedPage, positionOf } from "../core/lib/merged";
import type { Key, MergedList, Ranges, Tied } from "../core/lib/merged";
import { pageRows } from "../core/lib/paginate";
import type { ItemGate, Reach } from "../core/permissions/grants";
import { callBudget, times } from "../movies/reads";
import type { Reads } from "../movies/reads";
import { libraryGates, walkMusicLibraries } from "./access";
import { DOCUMENT_BYTES } from "./fit";
import { LIST_PAGE_MAX, pageRowsFor } from "./reads";

/**
 * The album, artist, and song lists over every music library a person may see, in one order: a page
 * reads only the libraries the caller may read, each through its own index, and merges them by the
 * list's key and each row's tie (`core/lib/merged.ts`), so a library they cannot see costs them
 * nothing and never leaves them an empty page (ADR 0005). A caller who sees more libraries than one
 * call can walk or read pages the household-wide index and decides each row, on the same cursor.
 */

/** A row of a list over libraries: each carries a tie unique across them (ADR 0005). */
type Listed = Tied & { readonly libraryId: Id<"libraries"> };

/** One list over libraries: its order, its indexes, and what showing a row takes. */
export interface LibraryList<Row extends Listed, K extends Key> extends MergedList<Row, K> {
  /** One library's rows, through its own index. */
  readonly inLibrary: (libraryId: Id<"libraries">) => Ranges<Row, K>;
  /** Every library's rows, through the household-wide index. */
  readonly everywhere: Ranges<Row, K>;
  /** Whether a row shows, given the caller's gate on its library. */
  readonly shows: (row: Row, gate: ItemGate) => boolean;
  /** What showing one row reads besides it, which the caller reads after the page. */
  readonly shown: Reads;
  /** What one row reads in the household-wide index besides its library's grants. */
  readonly rowReads: number;
}

/** The share of a page's read budget that walking the caller's libraries may spend. */
const WALK_SHARE = 0.25;

/**
 * Libraries one page merges at most. Reading each once costs two ranges and a row at its bound;
 * a caller who sees more pages the household-wide index instead.
 */
const MERGED_LIBRARIES_MAX = 100;

/**
 * One page of `list` for the caller of `reach`, with only the rows that show: merged across the
 * music libraries they may read when one call can walk and read them all, else from the
 * household-wide index with each row decided. Either way the call reserves what showing each row
 * reads (`list.shown`), so the caller presents the page within Convex's limits.
 */
export const libraryPage = async <Row extends Listed, K extends Key>(
  db: DatabaseReader,
  reach: Reach,
  list: LibraryList<Row, K>,
  options: PaginationOptions,
): Promise<PaginationResult<Row>> => {
  const after = positionOf(list, options.cursor);
  const through = positionOf(list, options.endCursor);
  const budget = callBudget(reach);
  const walked = await walkMusicLibraries(db, reach, budget.part(WALK_SHARE));

  const wanted =
    through === null ? Math.min(pageRows(options.numItems), LIST_PAGE_MAX) : LIST_PAGE_MAX;

  const reserve = times(list.shown, wanted);

  if (walked.complete && walked.gates.length <= MERGED_LIBRARIES_MAX && budget.take(reserve)) {
    const gates = new Map(walked.gates.map((gate) => [gate.library._id, gate]));

    const went = await mergeSources(
      { list, budget, through, rows: wanted },
      walked.gates.map((gate) => list.inLibrary(gate.library._id)),
      after,
    );

    if (went !== null) {
      const shown = went.rows.filter((row) => {
        const gate = gates.get(row.libraryId);

        return gate !== undefined && list.shows(row, gate);
      });

      return mergedPage(list, went, shown, after, through);
    }

    budget.settle(reserve);
  }

  // A page that decides each row reads its library and the library's grants for each, so it
  // holds as many rows as `pageRowsFor` lets it decide and show within a page's reads.
  const rows = Math.min(
    wanted,
    pageRowsFor(reach, list.rowReads, list.rowBytes + list.shown.bytes + DOCUMENT_BYTES.small),
  );

  const went = await mergeSources({ list, budget, through, rows }, [list.everywhere], after);

  // The walk spends at most a quarter of the budget and the merge gave back what it reserved, so
  // one read of the household-wide index always fits; a page that could not make one would leave
  // its caller asking for the same page forever.
  if (went === null) throw new Error("A music list could not pay for one read of its index");

  const gates = libraryGates(db, reach, "view");

  const decided = await Promise.all(
    went.rows.map(async (row) => {
      const gate = await gates(row.libraryId);

      return gate !== null && list.shows(row, gate) ? [row] : [];
    }),
  );

  return mergedPage(list, went, decided.flat(), after, through);
};
