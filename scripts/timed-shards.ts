import { relative, sep } from "node:path";

import { BaseSequencer } from "vitest/node";
import type { TestSpecification } from "vitest/node";

import measured from "./test-seconds.json" with { type: "json" };

/** Seconds a test file took in CI, by its path from the repository root. */
const seconds: Readonly<Record<string, number>> = measured;

/** What a file `test-seconds.json` does not list counts for: it took under two seconds. */
const UNLISTED_SECONDS = 1;

/** How `splitBySeconds` reads one of its items. */
export type Timed<Item> = {
  /** A name no two items share. It settles the order of items that take the same time. */
  readonly key: (item: Item) => string;

  /** How long the item takes to run. */
  readonly seconds: (item: Item) => number;
};

/**
 * Splits `items` into `count` shards that take about the same time. The slowest item goes
 * first, each into the shard with the least time so far, so no two shards differ by more than
 * the slowest item. The split depends on the set of items and not on their order, so every
 * shard of one run works out the same split.
 *
 * @returns The shards in order, each holding its items. Every item is in exactly one.
 */
export const splitBySeconds = <Item>(
  items: ReadonlyArray<Item>,
  count: number,
  timed: Timed<Item>,
): ReadonlyArray<ReadonlyArray<Item>> => {
  const slowestFirst = items
    .map((item) => ({ item, key: timed.key(item), seconds: timed.seconds(item) }))
    .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const shards = Array.from({ length: count }, () => ({ items: new Array<Item>(), seconds: 0 }));

  for (const { item, seconds: taken } of slowestFirst) {
    const lightest = shards.reduce((least, shard) =>
      shard.seconds < least.seconds ? shard : least,
    );

    lightest.items.push(item);
    lightest.seconds += taken;
  }

  return shards.map((shard) => shard.items);
};

/**
 * Vitest's `--shard=<index>/<count>` by measured time. Vitest's own split goes by a hash of the
 * file name, which left one CI shard at twice the time of another. The times come from
 * `test-seconds.json`, which `scripts/test-seconds.ts` writes from a CI run's logs.
 */
export class TimedShards extends BaseSequencer {
  /** The test files of this run's shard. */
  override shard(files: Array<TestSpecification>): Promise<Array<TestSpecification>> {
    const { root, shard } = this.ctx.config;

    if (shard === undefined) return Promise.resolve(files);

    const path = (file: TestSpecification) => relative(root, file.moduleId).split(sep).join("/");

    const shards = splitBySeconds(files, shard.count, {
      key: (file) => `${file.project.name} ${path(file)}`,
      seconds: (file) => seconds[path(file)] ?? UNLISTED_SECONDS,
    });

    return Promise.resolve([...(shards[shard.index - 1] ?? [])]);
  }
}
