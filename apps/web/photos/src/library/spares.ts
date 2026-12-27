import type { MonthTiles, Want } from "@/timeline/tile";

/** The most tiles kept that nothing asks for. */
const SPARE_TILES = 10_000;

/**
 * The most months kept that nothing asks for, each of which the server keeps up to date. The SDK
 * keeps those let go of last for some minutes more, which is what scrolling back finds.
 */
const SPARE_MONTHS = 6;

/**
 * Lets go of the months no want names, those loaded longest ago first, past what is spared. A month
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
  let months = spare.length - SPARE_MONTHS;

  if (over <= 0 && months <= 0) return tiles;

  const kept = new Map(tiles);

  for (const [month, { tiles: held }] of spare) {
    if (over <= 0 && months <= 0) break;

    kept.delete(month);
    over -= held.length;
    months -= 1;
  }

  return kept;
};
