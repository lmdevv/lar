import {
  getFunctionName,
  internalQueryGeneric,
  makeFunctionReference,
  paginationOptsValidator,
} from "convex/server";
import type {
  FieldTypeFromFieldPath,
  FunctionArgs,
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
import { v } from "convex/values";
import type { Validator, Value } from "convex/values";

import { internal } from "../../_generated/api";
import type { DataModel, Doc, TableNames } from "../../_generated/dataModel";
import type { DatabaseReader, QueryCtx } from "../../_generated/server";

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
 * most `PAGE_ROWS_MAX` rows when it is first loaded. Convex ignores the pagination read limits
 * when a page reloads up to a pinned cursor. Convex needs positive whole numbers for the read
 * limits, so the caller's `maximumRowsRead` goes through `pageRows` and its `maximumBytesRead`
 * through `pageBytes` first.
 */
export const paginate = <Table extends TableNames, Index extends IndexNames<TableInfo<Table>>>(
  db: DatabaseReader,
  list: IndexedList<Table, Index>,
  options: PaginationOptions,
): Promise<PaginationResult<Doc<Table>>> => {
  // Typed one step at a time: inferred as one chain, the query's type over every table of the
  // schema grows past what TypeScript can represent once a table has as many fields as `tracks`.
  const table: QueryInitializer<TableInfo<Table>> = db.query(list.table);

  const ordered: OrderedQuery<TableInfo<Table>> = table
    .withIndex(list.index, list.range)
    .order(list.order ?? "asc");

  return ordered.paginate(pageOptions(options));
};

const pageOptions = ({ maximumBytesRead, ...options }: PaginationOptions): PaginationOptions => ({
  ...options,
  numItems: pageRows(options.numItems),
  maximumRowsRead: pageRows(options.maximumRowsRead ?? PAGE_ROWS_MAX),
  ...pageBytes(maximumBytesRead),
});

type IndexField<Table extends TableNames, Index extends IndexNames<TableInfo<Table>>> = Extract<
  NamedIndex<TableInfo<Table>, Index>[number],
  string
>;

type Equality<Table extends TableNames, Index extends IndexNames<TableInfo<Table>>> = {
  readonly [Field in IndexField<Table, Index>]: readonly [
    Field,
    Extract<FieldTypeFromFieldPath<Doc<Table>, Field>, Value | undefined>,
  ];
}[IndexField<Table, Index>];

/** An indexed list narrowed by equality on the leading fields of the index, in index order. */
interface BoundedList<Table extends TableNames, Index extends IndexNames<TableInfo<Table>>> {
  readonly table: Table;
  readonly index: Index;
  readonly where?: ReadonlyArray<Equality<Table, Index>>;
  readonly order?: "asc" | "desc";
}

interface Bound {
  readonly field: string;
  readonly value?: Value;
}

type EqualityBuilder = IndexRange & {
  eq(field: string, value: Value | undefined): IndexRange;
};

const hasEquality = (range: IndexRange): range is EqualityBuilder => "eq" in range;

const applyBounds = (initial: IndexRange, bounds: ReadonlyArray<Bound>): IndexRange =>
  bounds.reduce((range, { field, value }) => {
    if (!hasEquality(range)) throw new Error("Index range no longer accepts equality");

    return range.eq(field, value);
  }, initial);

// The nested query receives Convex values already checked by the typed list and the runtime codec.
const indexValue: Validator<Value> = v.any();

/** The indexed read of a pinned page, inside the caller's nested transaction budget. */
export const readPinnedPage = internalQueryGeneric({
  args: {
    table: v.string(),
    index: v.string(),
    order: v.union(v.literal("asc"), v.literal("desc")),
    bounds: v.array(v.object({ field: v.string(), value: v.optional(indexValue) })),
    options: paginationOptsValidator,
  },
  handler: (ctx, { table, index, order, bounds, options }) =>
    ctx.db
      .query(table)
      .withIndex(index, (range) => applyBounds(range, bounds))
      .order(order)
      .paginate(pageOptions(options)),
});

/** The read and nested query capabilities needed to load a page. */
export type PageContext = Pick<QueryCtx, "db" | "runQuery">;

/**
 * Reads one page with a caller-specific row cap. Explicitly pinned pages use a nested
 * transaction because Convex applies its transaction limits even when it ignores page limits.
 */
export const paginateAtMost = async <
  Table extends TableNames,
  Index extends IndexNames<TableInfo<Table>>,
>(
  ctx: PageContext,
  list: BoundedList<Table, Index>,
  options: PaginationOptions,
  rows: number,
): Promise<PaginationResult<Doc<Table>>> => {
  const maxRows = Math.min(pageRows(options.maximumRowsRead ?? PAGE_ROWS_MAX), pageRows(rows));
  const page = { ...options, numItems: Math.min(pageRows(options.numItems), maxRows) };

  const bounds = (list.where ?? []).map(([field, value]) =>
    value === undefined ? { field } : { field, value },
  );

  const index = {
    table: list.table,
    index: list.index,
    order: list.order ?? "asc",
    range: (range: IndexRange) => applyBounds(range, bounds),
  };

  if (page.endCursor === undefined || page.endCursor === null) {
    const found = await paginate(ctx.db, index, page);

    return found.page.length > maxRows
      ? { ...found, page: [], pageStatus: "SplitRequired" }
      : found;
  }

  // The nested query reads only the table identified by this typed list.
  const read = makeFunctionReference<
    "query",
    FunctionArgs<typeof internal.core.lib.paginate.readPinnedPage>,
    PaginationResult<Doc<Table>>
  >(getFunctionName(internal.core.lib.paginate.readPinnedPage));

  const query = { table: list.table, index: String(list.index), order: index.order, bounds };

  const found = await ctx.runQuery(
    read,
    { ...query, options: page },
    {
      transactionLimits: { documentsRead: maxRows },
    },
  );

  if (found.pageStatus === "SplitRequired") {
    if (found.splitCursor !== undefined && found.splitCursor !== null)
      return { ...found, page: [] };

    // A read stopped after one or two rows has no midpoint. Its first row is inside the pinned
    // interval, so an open read of just that row supplies the interior split when needed.
    const first = await ctx.runQuery(
      read,
      { ...query, options: { cursor: page.cursor, numItems: 1 } },
      {
        transactionLimits: { documentsRead: 1 },
      },
    );

    return { ...found, page: [], splitCursor: first.continueCursor };
  }

  return found;
};
