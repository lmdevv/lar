import { describe, expect, it } from "vitest";

import { listedPage, listingOf, queueStateOf } from "./queue-listing";
import type { ListedPage, ListingPage, QueueInfo, QueueListing } from "./queue-listing";
import { entry } from "./testing/controller-harness";

const info = (current: string | null, revision: number): QueueInfo => ({
  current,
  shuffle: false,
  repeat: "off",
  autoplay: false,
  revision,
});

/** A queue entry as a listing names it: the song and the entry's own id. */
interface Listed {
  readonly trackId: string;
  readonly itemId: string;
}

const listed = (trackId: string, itemId: string): Listed => ({ trackId, itemId });

const toEntry = (row: Listed) => entry(row.trackId, row.itemId);

const page = (revision: number, ...rows: ReadonlyArray<Listed>): ListedPage<Listed> => ({
  rows,
  revision,
});

/** Whether `listing` is the whole listing of a queue state at `revision`. */
const wholeAt = (listing: QueueListing<Listed>, revision: number): boolean =>
  queueStateOf(info("2", revision), listing, toEntry).complete;

describe("the queue's listing", () => {
  const a = listed("a", "1");
  const b = listed("b", "2");

  it("is whole only with every page in at the revision of the state it goes with", () => {
    expect(wholeAt(listingOf([page(4, a), page(4, b)], true), 4)).toBe(true);
    // A retrying page keeps its last answer, read before the queue moved on.
    expect(wholeAt(listingOf([page(3, a), page(3, b)], true), 4)).toBe(false);
    // Pages read at different revisions can leave an entry out between them.
    expect(wholeAt(listingOf([page(4, a), page(3)], true), 4)).toBe(false);
    // The last whole listing, kept while the pages load again.
    expect(wholeAt(listingOf([page(4, a), page(4, b)], false), 4)).toBe(false);
  });

  it("keeps the rows in page order whatever their revisions", () => {
    expect(listingOf([page(1, a), page(2, b)], true)).toEqual({ rows: [a, b], revision: null });
  });

  it("holds a page as one row, the same object until the page changes", () => {
    let state:
      | { readonly status: "loading" }
      | {
          readonly status: "success";
          readonly data: ListingPage<Listed>;
        } = { status: "loading" };

    const watched = listedPage<Listed>({
      subscribe: () => () => undefined,
      getSnapshot: () => state,
    });

    expect(watched.getSnapshot()).toEqual({ status: "loading" });

    state = {
      status: "success",
      data: { page: [a, b], isDone: true, continueCursor: "end", revision: 7 },
    };

    const first = watched.getSnapshot();

    expect(first).toEqual({
      status: "success",
      data: {
        page: [{ rows: [a, b], revision: 7 }],
        isDone: true,
        continueCursor: "end",
        revision: 7,
      },
    });
    expect(watched.getSnapshot()).toBe(first);
  });
});
