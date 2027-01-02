import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { ItemGate } from "../core/permissions/grants";
import { titleFacts } from "./items";
import { settleRead, titlesAffordable, titlesOf } from "./reads";
import type { ReadBudget } from "./reads";

type Kind = Doc<"titles">["kind"];

type Title = Doc<"titles">;

interface Stream {
  readonly gate: ItemGate;
  readonly buffer: ReadonlyArray<Title>;
  readonly last: Title | null;
  readonly ended: boolean;
  readonly batch: number;
}

/**
 * Titles a library's first read takes: one, so a merge across many libraries reads little from
 * each, and a library whose titles keep coming out newest reads twice as many each time.
 */
const FIRST_BATCH = 1;

/** The ranges a batch after the first reads: the rest of its added time, then older ones. */
const BATCH_RANGES = 2;

/** Newest first, as the `(library, kind, added, tie)` indexes order titles read backwards. */
const newerFirst = (left: Title, right: Title): number =>
  right.addedAt - left.addedAt || (left.tie < right.tie ? 1 : left.tie > right.tie ? -1 : 0);

/**
 * The newest titles of a library, of `kind` or of any kind, after `last` in index order: the
 * rest of its added time below its tie, then older ones. A tie is unique, so this names the
 * exact row to go on from, whatever was added or removed since.
 */
const batchOf = async (
  db: DatabaseReader,
  gate: ItemGate,
  kind: Kind | undefined,
  last: Title | null,
  count: number,
): Promise<ReadonlyArray<Title>> => {
  const libraryId = gate.library._id;

  const ofLibrary = () =>
    kind === undefined
      ? {
          start: () =>
            db
              .query("titles")
              .withIndex("by_library_added", (q) => q.eq("libraryId", libraryId))
              .order("desc"),
          tie: (title: Title) =>
            db
              .query("titles")
              .withIndex("by_library_added", (q) =>
                q.eq("libraryId", libraryId).eq("addedAt", title.addedAt).lt("tie", title.tie),
              )
              .order("desc"),
          past: (title: Title) =>
            db
              .query("titles")
              .withIndex("by_library_added", (q) =>
                q.eq("libraryId", libraryId).lt("addedAt", title.addedAt),
              )
              .order("desc"),
        }
      : {
          start: () =>
            db
              .query("titles")
              .withIndex("by_library_kind_added", (q) =>
                q.eq("libraryId", libraryId).eq("kind", kind),
              )
              .order("desc"),
          tie: (title: Title) =>
            db
              .query("titles")
              .withIndex("by_library_kind_added", (q) =>
                q
                  .eq("libraryId", libraryId)
                  .eq("kind", kind)
                  .eq("addedAt", title.addedAt)
                  .lt("tie", title.tie),
              )
              .order("desc"),
          past: (title: Title) =>
            db
              .query("titles")
              .withIndex("by_library_kind_added", (q) =>
                q.eq("libraryId", libraryId).eq("kind", kind).lt("addedAt", title.addedAt),
              )
              .order("desc"),
        };

  const ranges = ofLibrary();

  if (last === null) return ranges.start().take(count);

  const sameAdded = await ranges.tie(last).take(count);

  return sameAdded.length >= count
    ? sameAdded
    : [...sameAdded, ...(await ranges.past(last).take(count - sameAdded.length))];
};

/** Reads a stream's next batch when the budget pays for it, or ends it as spent. */
const refill = async (
  db: DatabaseReader,
  stream: Stream,
  kind: Kind | undefined,
  budget: ReadBudget,
  want: number,
): Promise<Stream> => {
  const batch = Math.min(stream.batch, titlesAffordable(budget));
  const cost = titlesOf(batch, stream.last === null ? 1 : BATCH_RANGES);

  if (batch < 1 || !budget.take(cost)) {
    return { ...stream, ended: true };
  }

  const read = await batchOf(db, stream.gate, kind, stream.last, batch);

  settleRead(budget, cost, read);

  return {
    gate: stream.gate,
    buffer: read,
    last: read.at(-1) ?? stream.last,
    ended: read.length < batch,
    batch: Math.min(want, batch * 2),
  };
};

interface Merge {
  readonly streams: ReadonlyArray<Stream>;
  readonly found: ReadonlyArray<Title>;
}

const mergeStep = async (
  db: DatabaseReader,
  merge: Merge,
  kind: Kind | undefined,
  budget: ReadBudget,
  want: number,
): Promise<Merge> => {
  if (merge.found.length >= want) return merge;

  const streams = await Promise.all(
    merge.streams.map(async (stream) =>
      stream.buffer.length === 0 && !stream.ended ? refill(db, stream, kind, budget, want) : stream,
    ),
  );

  const newest = streams.reduce<number>((best, stream, index) => {
    const head = stream.buffer[0];
    const current = streams[best]?.buffer[0];

    return head !== undefined && (current === undefined || newerFirst(head, current) < 0)
      ? index
      : best;
  }, -1);

  const from = streams[newest];
  const head = from?.buffer[0];

  if (from === undefined || head === undefined) return { streams, found: merge.found };

  const next = streams.map((stream, index) =>
    index === newest
      ? {
          gate: stream.gate,
          buffer: stream.buffer.slice(1),
          last: stream.last,
          ended: stream.ended,
          batch: stream.batch,
        }
      : stream,
  );

  const admitted = head.purging !== true && from.gate.admits(titleFacts(head));

  return mergeStep(
    db,
    { streams: next, found: admitted ? [...merge.found, head] : merge.found },
    kind,
    budget,
    want,
  );
};

/**
 * The `want` most recently added titles, of `kind` or of any kind, across the libraries of
 * `gates` that each library's gate admits, newest first. It merges the libraries' own newest
 * titles from their `(library, kind, added)` index a batch at a time, reading a library further
 * only while its titles are still among the newest, so every library counts and none reads more
 * than the merge needs. Every read is charged to `budget`; when it runs out, the merge answers
 * the newest it found among what it read.
 */
export const newestAcross = async (
  db: DatabaseReader,
  gates: ReadonlyArray<ItemGate>,
  kind: Kind | undefined,
  want: number,
  budget: ReadBudget,
): Promise<ReadonlyArray<Title>> => {
  const merged = await mergeStep(
    db,
    {
      streams: gates.map((gate) => ({
        gate,
        buffer: [],
        last: null,
        ended: false,
        batch: FIRST_BATCH,
      })),
      found: [],
    },
    kind,
    budget,
    want,
  );

  return merged.found;
};
