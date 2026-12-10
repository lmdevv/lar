import type {
  OrderedQuery,
  QueryInitializer,
  IndexNames,
  IndexRange,
  IndexRangeBuilder,
  NamedIndex,
  NamedTableInfo,
  PaginationOptions,
  PaginationResult,
} from "convex/server";

import type { DataModel, Doc, TableNames } from "../../_generated/dataModel";
import type { DatabaseReader } from "../../_generated/server";

/**
 * One Convex call may read at most 32,000 documents (ADR 0013), so a page stays far inside that
 * and leaves room for the rest of the call.
 */
export const PAGE_ROWS_MAX = 1000;

type TableInfo<Table extends TableNames> = NamedTableInfo<DataModel, Table>;

export interface IndexedList<Table extends TableNames, Index extends IndexNames<TableInfo<Table>>> {
  readonly table: Table;
  readonly index: Index;
  readonly range?: (
    q: IndexRangeBuilder<Doc<Table>, NamedIndex<TableInfo<Table>, Index>>,
  ) => IndexRange;
  readonly order?: "asc" | "desc";
}

/**
 * A caller's count of rows as a whole number from 1 to `PAGE_ROWS_MAX`: a fraction rounds down,
 * and a count that is not finite becomes `PAGE_ROWS_MAX`.
 */
export const pageRows = (requested: number): number =>
  Number.isFinite(requested)
    ? Math.min(Math.max(Math.floor(requested), 1), PAGE_ROWS_MAX)
    : PAGE_ROWS_MAX;

/**
 * A caller's `maximumBytesRead` as a whole number from 1 to `Number.MAX_SAFE_INTEGER`, which still
 * reaches Convex as one, or none when it is not finite, which leaves the page to Convex's own limit.
 */
const pageBytes = (requested: number | undefined): { readonly maximumBytesRead?: number } =>
  requested !== undefined && Number.isFinite(requested)
    ? { maximumBytesRead: Math.min(Math.max(Math.floor(requested), 1), Number.MAX_SAFE_INTEGER) }
    : {};

/**
 * Reads one page of a list by index, so no list call scans a table (ADR 0013). The page holds at
 * most `PAGE_ROWS_MAX` rows, and the call reads at most `PAGE_ROWS_MAX` rows, or the caller's
 * `maximumRowsRead` when that is smaller. A page that a reactive client reloads up to its
 * `endCursor` may grow past `numItems` rows that way; past `PAGE_ROWS_MAX`, Convex asks the
 * client to split it. Convex fails a call whose read limits are not whole numbers of at least 1,
 * so the caller's `maximumRowsRead` goes through `pageRows` and its `maximumBytesRead` through
 * `pageBytes` first.
 */
export const paginate = <Table extends TableNames, Index extends IndexNames<TableInfo<Table>>>(
  db: DatabaseReader,
  list: IndexedList<Table, Index>,
  options: PaginationOptions,
): Promise<PaginationResult<Doc<Table>>> => {
  const numItems = pageRows(options.numItems);
  // Typed one step at a time: inferred as one chain, the query's type over every table of the
  // schema grows past what TypeScript can represent once a table has as many fields as `tracks`.
  const table: QueryInitializer<TableInfo<Table>> = db.query(list.table);

  const ordered: OrderedQuery<TableInfo<Table>> = table
    .withIndex(list.index, list.range)
    .order(list.order ?? "asc");

  const { maximumBytesRead, ...rest } = options;

  return ordered.paginate({
    ...rest,
    numItems,
    maximumRowsRead: pageRows(options.maximumRowsRead ?? PAGE_ROWS_MAX),
    ...pageBytes(maximumBytesRead),
  });
};

/**
 * Reads one page of at most `rows` rows. Convex ignores `maximumRowsRead` when a reactive client
 * reloads up to its `endCursor`, so past `rows` this returns an empty `SplitRequired` page and the
 * client splits it at Convex's `splitCursor`.
 */
export const paginateAtMost = async <
  Table extends TableNames,
  Index extends IndexNames<TableInfo<Table>>,
>(
  db: DatabaseReader,
  list: IndexedList<Table, Index>,
  options: PaginationOptions,
  rows: number,
): Promise<PaginationResult<Doc<Table>>> => {
  const found = await paginate(db, list, {
    ...options,
    numItems: Math.min(pageRows(options.numItems), rows),
  });

  return found.page.length > rows ? { ...found, page: [], pageStatus: "SplitRequired" } : found;
};
