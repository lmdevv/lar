import { useCallback, useEffect, useRef, useState } from "react";

import type { MonthBucket, MonthTiles, Want } from "../timeline/tile";
import { editCollection } from "./edits";
import type { Edit, LiveCollection } from "./edits";
import type { Library } from "./library";

const PAGE = 200;

const AT_ONCE = 3;

/** The most tiles kept that nothing asks for. */
const SPARE_TILES = 10_000;

/** What is loaded of a collection, and the ways to load and change it. */
export interface LibraryTiles {
  readonly months: ReadonlyArray<MonthBucket>;
  readonly tiles: ReadonlyMap<string, MonthTiles>;
  readonly want: (wants: ReadonlyArray<Want>) => void;
  /** Changes the collection as other devices would, in one update. */
  readonly edit: (edits: ReadonlyArray<Edit>) => void;
}

/**
 * Lets go of the months no want names, those loaded longest ago first, past the spare tiles. A month
 * that turned out empty stays, as the timeline asks of whoever gives it its tiles.
 */
export const withoutSpares = (
  tiles: ReadonlyMap<string, MonthTiles>,
  wants: ReadonlyArray<Want>,
): ReadonlyMap<string, MonthTiles> => {
  const wanted = new Set(wants.map(({ month }) => month));

  const spare = [...tiles].filter(
    ([month, { tiles: held }]) => held.length > 0 && !wanted.has(month),
  );

  let over = spare.reduce((sum, [, { tiles: held }]) => sum + held.length, 0) - SPARE_TILES;

  if (over <= 0) return tiles;

  const kept = new Map(tiles);

  for (const [month, { tiles: held }] of spare) {
    if (over <= 0) break;

    kept.delete(month);
    over -= held.length;
  }

  return kept;
};

/**
 * Loads a collection the way a server's cursor would: a month's tiles in pages from the newest on,
 * each `delay` milliseconds away, a few at a time. It keeps the months that are asked for and some
 * more, as an app with a bounded cache does.
 */
export const useLibraryTiles = (library: Library, delay: number): LibraryTiles => {
  const [shown, setShown] = useState<LiveCollection>(() => ({
    months: library.months,
    tiles: new Map(),
    edited: new Map(),
  }));

  const loaded = useRef(shown);
  const wanted = useRef<ReadonlyArray<Want>>([]);
  const loading = useRef(new Map<string, number>());

  const show = useCallback((next: LiveCollection): void => {
    loaded.current = next;
    setShown(next);
  }, []);

  const load = useCallback(() => {
    const loadNext = (): void => {
      for (const { month, count } of wanted.current) {
        const have = loaded.current.tiles.get(month);
        const due = have === undefined || (!have.done && have.tiles.length < count);

        if (due && !loading.current.has(month) && loading.current.size < AT_ONCE) {
          const timer = window.setTimeout(() => {
            const { tiles, edited } = loaded.current;
            const held = tiles.get(month)?.tiles ?? [];
            const whole = edited.get(month);

            const page =
              whole?.slice(held.length, held.length + PAGE) ??
              library.page(month, held.length, PAGE);

            const next = new Map(tiles);

            loading.current.delete(month);
            // Put back at the end, so the months loaded longest ago come first.
            next.delete(month);
            next.set(month, { tiles: [...held, ...page], done: page.length < PAGE });
            show({ ...loaded.current, tiles: withoutSpares(next, wanted.current) });
            loadNext();
          }, delay);

          loading.current.set(month, timer);
        }
      }
    };

    loadNext();
  }, [library, delay, show]);

  useEffect(() => {
    const { current } = loading;

    load();

    return () => {
      for (const timer of current.values()) window.clearTimeout(timer);

      current.clear();
    };
  }, [load]);

  const want = useCallback(
    (wants: ReadonlyArray<Want>) => {
      const tiles = withoutSpares(loaded.current.tiles, wants);

      wanted.current = wants;

      if (tiles !== loaded.current.tiles) show({ ...loaded.current, tiles });

      load();
    },
    [load, show],
  );

  const edit = useCallback(
    (edits: ReadonlyArray<Edit>) => {
      show(
        editCollection(
          loaded.current,
          (month) => library.page(month, 0, Number.POSITIVE_INFINITY),
          edits,
        ),
      );

      load();
    },
    [library, load, show],
  );

  return { months: shown.months, tiles: shown.tiles, want, edit };
};
