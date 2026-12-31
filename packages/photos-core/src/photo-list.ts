import type { AlbumId } from "./album";
import { isFailure } from "./failure";
import { monthOf } from "./neighbors";
import type { PageOf, PageSpan, PageTrouble, Paged, PagedStore, Paging, Watch } from "./paging";
import { tileOf } from "./row";
import type { PhotoRow } from "./row";
import { withoutSpares } from "./spares";
import type { MonthBucket, MonthTiles, Tile, Want } from "./tile";

/** What stops a list from loading: trouble that may pass, or more libraries than one list takes. */
export type ListFailure =
  | ({ readonly kind: "trouble" } & PageTrouble)
  | { readonly kind: "crowded" };

const troubleOf = ({ message, retry }: PageTrouble) =>
  ({ kind: "trouble", message, retry }) as const;

/** A list of photos as a screen shows it. */
export interface ShownPhotos {
  /** The months it has photos in, in the list's order; null until the server has said. */
  readonly months: ReadonlyArray<MonthBucket> | null;
  readonly tiles: ReadonlyMap<string, MonthTiles>;
  /** The first failure of the list or a month that is asked for. */
  readonly failure: ListFailure | null;
}

/** Who asks for tiles: the grid for what is in view, the viewer for the photos beside its own. */
type Asker = "grid" | "viewer";

/** A live list of photos by date, which loads the tiles that are asked for. */
export interface PhotoList {
  readonly subscribe: (onChange: () => void) => () => void;
  readonly getSnapshot: () => ShownPhotos;
  /** Says which tiles `asker` needs from now on, in place of what it asked for before. */
  readonly want: (asker: Asker, wants: ReadonlyArray<Want>) => void;
}

/** Photos per page. */
export const PAGE_ROWS = 200;

/** Follows a page of a list that starts at a cursor. */
type PageAt = (span: PageSpan) => Watch<PageOf<PhotoRow>>;

/** Listeners, and a snapshot made again only once something changed. */
const publisher = (make: () => ShownPhotos) => {
  const listeners = new Set<() => void>();
  let shown: ShownPhotos | null = null;

  return {
    listeners,
    getSnapshot: (): ShownPhotos => {
      shown ??= make();

      return shown;
    },
    changed: (): void => {
      shown = null;

      for (const listener of listeners) listener();
    },
  };
};

/** The wants of every asker, each month once with the most any of them asks for. */
const allWants = (wants: ReadonlyMap<Asker, ReadonlyArray<Want>>): ReadonlyArray<Want> => {
  const counts = new Map<string, number>();

  for (const { month, count } of [...wants.values()].flat()) {
    counts.set(month, Math.max(count, counts.get(month) ?? 0));
  }

  return [...counts].map(([month, count]) => ({ month, count }));
};

const failureOf = (paged: Paged<PhotoRow>): ListFailure | null => {
  if (paged.status === "failed") return troubleOf(paged);

  return paged.status === "ready" && paged.next.kind === "failed" ? troubleOf(paged.next) : null;
};

/**
 * The rows' tiles, each photo once: one whose date moves can be on two pages for a moment.
 *
 * @param album - The album the rows are of, or null.
 * @param before - The tiles shown until now.
 */
const tilesOf = (
  rows: ReadonlyArray<PhotoRow>,
  album: AlbumId | null,
  before: ReadonlyArray<Tile>,
): ReadonlyArray<Tile> => {
  const last = new Map(before.map((tile) => [tile.id, tile]));
  const seen = new Set<string>();

  return rows.flatMap((row) => {
    if (seen.has(row.id)) return [];

    seen.add(row.id);

    return [tileOf(row, album, last.get(row.id))];
  });
};

/**
 * What a month shows for its pages: what it showed before while a page above its end is on its way
 * again, so photos on the screen don't go and come back.
 */
const shownOf = (
  paged: Paged<PhotoRow>,
  album: AlbumId | null,
  before: MonthTiles | null,
): MonthTiles | null => {
  if (paged.status !== "ready") return before;

  const { rows, next } = paged;
  const partial = next.kind === "loading" || next.kind === "failed";

  if (partial && rows.length < (before?.tiles.length ?? 0)) return before;

  return { tiles: tilesOf(rows, album, before?.tiles ?? []), done: next.kind === "done" };
};

/** One month's pages, live while the list is on a screen. */
interface MonthPages {
  readonly pages: PagedStore<PhotoRow>;
  stop: (() => void) | null;
  shown: MonthTiles | null;
}

/**
 * The photos of a shelf, whose months the server counts, each month loaded in pages of its own when
 * something asks for it. It keeps the months asked for and some more, all live.
 *
 * @param paging - What the client pages with, and words failures with.
 * @param counts - Follows the months and their counts.
 * @param pageAt - Follows a page of one month.
 */
export const shelfList = (
  { pagedStore, describeFailure }: Paging,
  counts: Watch<ReadonlyArray<MonthBucket>>,
  pageAt: (month: string) => PageAt,
): PhotoList => {
  const wants = new Map<Asker, ReadonlyArray<Want>>();
  const loaded = new Map<string, MonthPages>();
  let months: ReadonlyArray<MonthBucket> | null = null;
  let stopCounts: (() => void) | null = null;

  const failure = (): ListFailure | null => {
    const state = counts.getSnapshot();

    if (state.status === "error") {
      // The only thing about the months of a shelf the server can call wrong is how many places
      // they are of.
      return isFailure(state.error, "InvalidArgs")
        ? { kind: "crowded" }
        : troubleOf({ message: describeFailure(state.error), retry: state.retry });
    }

    for (const { month } of allWants(wants)) {
      const pages = loaded.get(month)?.pages.getSnapshot();
      const failed = pages === undefined ? null : failureOf(pages);

      if (failed !== null) return failed;
    }

    return null;
  };

  const { listeners, getSnapshot, changed } = publisher(() => ({
    months,
    tiles: shownTiles(),
    failure: failure(),
  }));

  const shownTiles = (): ReadonlyMap<string, MonthTiles> =>
    new Map([...loaded].flatMap(([month, { shown }]) => (shown === null ? [] : [[month, shown]])));

  /** Reads what a month's pages hold now, and asks for the next one while more is wanted. */
  const read = (month: string): void => {
    const entry = loaded.get(month);

    if (entry === undefined) return;

    const paged = entry.pages.getSnapshot();
    const wanted = allWants(wants).find((want) => want.month === month)?.count ?? 0;

    entry.shown = shownOf(paged, null, entry.shown);

    if (paged.status === "ready" && paged.next.kind === "more" && paged.rows.length < wanted) {
      paged.next.load();
    }
  };

  /** Keeps a month's pages live, and reads them. */
  const follow = (month: string, entry: MonthPages): void => {
    entry.stop = entry.pages.subscribe(() => {
      read(month);
      changed();
    });

    read(month);
  };

  const drop = (month: string): void => {
    loaded.get(month)?.stop?.();
    loaded.delete(month);
  };

  /** Follows the months asked for and lets go of the rest past what is spared. */
  const load = (): void => {
    const wanted = allWants(wants);

    for (const { month } of wanted) {
      const entry = loaded.get(month) ?? {
        pages: pagedStore(pageAt(month)),
        stop: null,
        shown: null,
      };

      // Put back at the end, so the months asked for longest ago come first.
      loaded.delete(month);
      loaded.set(month, entry);

      if (entry.stop === null) follow(month, entry);
      else read(month);
    }

    const kept = withoutSpares(shownTiles(), wanted);
    const named = new Set(wanted.map(({ month }) => month));

    for (const month of loaded.keys()) {
      if (!kept.has(month) && !named.has(month)) drop(month);
    }
  };

  const readCounts = (): void => {
    const state = counts.getSnapshot();

    if (state.status === "success") months = state.data;
  };

  const start = (): void => {
    stopCounts = counts.subscribe(() => {
      readCounts();
      changed();
    });

    readCounts();
    load();
  };

  /** Stops following, and keeps what is on the screen to show at once when it is back. */
  const stop = (): void => {
    const named = new Set(allWants(wants).map(({ month }) => month));

    stopCounts?.();
    stopCounts = null;

    for (const [month, entry] of loaded) {
      if (named.has(month)) {
        entry.stop?.();
        entry.stop = null;
      } else {
        drop(month);
      }
    }
  };

  return {
    subscribe: (onChange) => {
      const listener = (): void => onChange();

      listeners.add(listener);

      if (listeners.size === 1) {
        start();
        changed();
      }

      return () => {
        listeners.delete(listener);

        if (listeners.size === 0) stop();
      };
    },
    getSnapshot,
    want: (asker, asked) => {
      wants.set(asker, asked);

      if (stopCounts === null) return;

      load();
      changed();
    },
  };
};

/** The tiles by month. The last month has more to come, unknown how many, unless `done`. */
const byMonth = ({ tiles, done }: MonthTiles): Pick<ShownPhotos, "months" | "tiles"> => {
  const months = Map.groupBy(tiles, monthOf);
  const last = [...months.keys()].at(-1);

  return {
    months: [...months].map(([month, { length }]) => ({
      month,
      count: month === last && !done ? length + 1 : length,
    })),
    tiles: new Map(
      [...months].map(([month, held]) => [month, { tiles: held, done: done || month !== last }]),
    ),
  };
};

/**
 * Photos listed in one run, whose months are known only as far as they are loaded: the next page
 * loads when something asks past the last one. All loaded pages stay live, since each starts where
 * the one before it ends, and they alone say which months there are.
 *
 * @param paging - What the client pages with.
 * @param album - The album the photos are of, or null.
 */
export const wholeList = (
  { pagedStore }: Pick<Paging, "pagedStore">,
  pageAt: PageAt,
  album: AlbumId | null = null,
): PhotoList => {
  const wants = new Map<Asker, ReadonlyArray<Want>>();
  const pages = pagedStore(pageAt);
  let shown: MonthTiles | null = null;
  let stop: (() => void) | null = null;

  const { listeners, getSnapshot, changed } = publisher(() => ({
    ...(shown === null ? { months: null, tiles: new Map<string, MonthTiles>() } : byMonth(shown)),
    failure: failureOf(pages.getSnapshot()),
  }));

  const read = (): void => {
    const paged = pages.getSnapshot();

    shown = shownOf(paged, album, shown);

    if (paged.status !== "ready" || paged.next.kind !== "more" || shown === null) return;

    const months = byMonth(shown);
    const last = months.months?.at(-1);
    const held = last === undefined ? 0 : (months.tiles.get(last.month)?.tiles.length ?? 0);
    const wanted = allWants(wants).find(({ month }) => month === last?.month)?.count ?? 0;

    if (wanted > held) paged.next.load();
  };

  return {
    subscribe: (onChange) => {
      const listener = (): void => onChange();

      listeners.add(listener);

      if (stop === null) {
        stop = pages.subscribe(() => {
          read();
          changed();
        });

        read();
        changed();
      }

      return () => {
        listeners.delete(listener);

        if (listeners.size > 0) return;

        stop?.();
        stop = null;
      };
    },
    getSnapshot,
    want: (asker, asked) => {
      wants.set(asker, asked);

      if (stop !== null) read();
    },
  };
};
