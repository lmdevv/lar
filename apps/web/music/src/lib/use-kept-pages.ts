import { pagedStore } from "@lar-media/ui/lib/pages";
import type { PageOpts, Paged, PagedQuery } from "@lar-media/ui/lib/pages";
import { useState, useSyncExternalStore } from "react";

import { useMe } from "./platform";

interface Held<Args, Row> {
  readonly query: PagedQuery<Args, Row>;
  /** Whose list it is, and of what. */
  readonly key: string;
  readonly store: ReturnType<typeof pagedStore<Row>>;
}

/** The list a screen showed last, so Back finds every page of it. Make one per screen. */
export class KeptPages<Args, Row> {
  #held: Held<Args, Row> | null = null;

  /**
   * The list kept for `query` and `key`, or the one `open` makes, kept in its place. A list that
   * failed is opened again, so the error screen's "Try again" asks the server.
   */
  of(query: PagedQuery<Args, Row>, key: string, open: () => Held<Args, Row>["store"]) {
    const held = this.#held;

    if (
      held !== null &&
      held.query === query &&
      held.key === key &&
      held.store.getSnapshot().status !== "failed"
    ) {
      return held.store;
    }

    const store = open();

    this.#held = { query, key, store };

    return store;
  }
}

/**
 * Follows a paginated query as `usePages` does, and opens it again with every page it had loaded
 * when the same person comes back to it, so the browser's Back finds the row they left. The rows
 * show as they were until the server answers with what changed. Remount the component to follow
 * other arguments.
 */
export const useKeptPages = <Args, Row>(
  kept: KeptPages<Args, Row>,
  query: PagedQuery<Args, Row>,
  argsAt: (paginationOpts: PageOpts) => Args,
  rows: number,
): Paged<Row> => {
  const person = useMe()?.userId ?? "";

  const [store] = useState(() =>
    kept.of(query, JSON.stringify([person, argsAt({ numItems: rows, cursor: null })]), () =>
      pagedStore((span) => query.watch(argsAt({ numItems: rows, ...span }))),
    ),
  );

  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
};
