/**
 * Reads an index on a time in stretches. Convex's SQLite reads all of a range for each hundred rows
 * taken of it, so a job that takes a hundred at a time off a range that holds everything there is
 * reads its rows squared. In a stretch of a few hundred rows, each such read costs only that.
 */

/** The shortest time one read looks into, in milliseconds. */
const SPAN_MIN_MS = 1000;

/** A read looks into this part of the time that was looked through before it, or `SPAN_MIN_MS`. */
const SPAN_SHARE = 1 / 8;

/**
 * The most rows one read takes, after which the stretch ends, though there are more in the time it
 * looked into. They are what Convex answers for one read of the range. A thousand would take ten, and
 * with 50,000 rows in the range, more than the fifteen seconds that a call may last on a slow server.
 */
const READ_MAX = 100;

/** The times after `after`, up to `through` with it. */
export interface Span {
  readonly after: number;
  readonly through: number;
}

/** The `after` of a stretch that no row is before, as every time is 0 or later. */
export const BEFORE_ALL = -1;

/** Rows of an index on a time, the newest first, from what is after `after`. */
export interface Stretch<Row> {
  readonly rows: ReadonlyArray<Row>;
  readonly after: number;
}

interface Read<Row> {
  /** Rows after which the search is over. */
  readonly enough: number;
  /** Up to `count` rows of a span, the newest first. */
  readonly newest: (span: Span, count: number) => Promise<ReadonlyArray<Row>>;
  readonly timeOf: (row: Row) => number;
}

const searchBelow = async <Row>(
  read: Read<Row>,
  start: number,
  through: number,
  found: ReadonlyArray<Row>,
): Promise<Stretch<Row>> => {
  if (through <= BEFORE_ALL) return { rows: found, after: BEFORE_ALL };

  const span = Math.max(SPAN_MIN_MS, Math.floor((start - through) * SPAN_SHARE));
  const after = Math.max(through - span, BEFORE_ALL);
  const more = await read.newest({ after, through }, READ_MAX);
  const rows = [...found, ...more];
  const last = more.at(-1);

  // One before the last row's time, so rows of one time are never parted.
  if (more.length === READ_MAX && last !== undefined) {
    return { rows, after: read.timeOf(last) - 1 };
  }

  return rows.length >= read.enough ? { rows, after } : searchBelow(read, start, after, rows);
};

/**
 * Finds the stretch that ends at `through` and holds the newest rows up to there: `enough` of them
 * or more, unless one read finds `READ_MAX` or the index ends first. It looks back in spans that
 * grow with the distance, some 170 of them for all the time since 1970, nearly all of them empty. So
 * what one read opens is at most an eighth as long as the time since `through`: under eight minutes
 * of rows from an hour ago, and only for the first stretch behind such a gap. The search for the next
 * starts where it ends.
 */
export const stretchBelow = <Row>(through: number, read: Read<Row>): Promise<Stretch<Row>> =>
  searchBelow(read, through, through, []);
