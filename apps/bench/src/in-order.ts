/**
 * Runs `run` on each item after the previous call settled, and returns the results in order. The
 * benchmark runs one agent at a time and changes one server, so its steps never overlap.
 */
export const inOrder = async <Item, Result>(
  items: ReadonlyArray<Item>,
  run: (item: Item, index: number) => Promise<Result>,
): Promise<ReadonlyArray<Result>> => {
  const results: Array<Result> = [];

  await items.reduce<Promise<void>>(async (previous, item, index) => {
    await previous;
    results.push(await run(item, index));
  }, Promise.resolve());

  return results;
};
