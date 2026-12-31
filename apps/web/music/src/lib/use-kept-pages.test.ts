import { NotFound } from "@lar-media/contracts/errors";
import { pagedStore } from "@lar-media/ui/lib/pages";
import type { PageOf, PagedQuery } from "@lar-media/ui/lib/pages";
import { describe, expect, it } from "vitest";

import { KeptPages } from "./use-kept-pages";

type Answer = ReturnType<ReturnType<PagedQuery<null, string>["watch"]>["getSnapshot"]>;

const rows: Answer = {
  status: "success",
  data: { page: ["Rock"], isDone: true, continueCursor: "rock" } satisfies PageOf<string>,
};

const failure: Answer = {
  status: "error",
  error: new NotFound({ message: "No such genre" }),
  retry: () => undefined,
};

/** A query that answers what `answer` holds when a list opens. */
const queryOf = (answer: () => Answer): PagedQuery<null, string> => ({
  watch: () => {
    const state = answer();

    return { subscribe: () => () => undefined, getSnapshot: () => state };
  },
});

describe("KeptPages", () => {
  it("gives a list back to the screen that returns to it, and opens another for another key", () => {
    const query = queryOf(() => rows);
    const kept = new KeptPages<null, string>();
    const open = () => pagedStore(() => query.watch(null));
    const store = kept.of(query, "rock", open);

    expect(kept.of(query, "rock", open)).toBe(store);
    expect(kept.of(query, "jazz", open)).not.toBe(store);
  });

  it("opens a list that failed again, so it shows once the server answers", () => {
    let answer: Answer = failure;
    const query = queryOf(() => answer);
    const kept = new KeptPages<null, string>();
    const open = () => pagedStore(() => query.watch(null));

    expect(kept.of(query, "rock", open).getSnapshot().status).toBe("failed");
    answer = rows;
    expect(kept.of(query, "rock", open).getSnapshot()).toMatchObject({
      status: "ready",
      rows: ["Rock"],
    });
  });
});
