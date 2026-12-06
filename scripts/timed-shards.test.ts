import { describe, expect, it } from "vitest";

import { splitBySeconds } from "./timed-shards";

type File = { readonly name: string; readonly seconds: number };

const timed = { key: (file: File) => file.name, seconds: (file: File) => file.seconds };

const total = (shard: ReadonlyArray<File>) => shard.reduce((sum, file) => sum + file.seconds, 0);

const SECONDS = [1, 2, 5, 40] as const;

/** Every list of up to `length` files whose times come from `SECONDS`, each file named apart. */
const fileLists = (length: number): ReadonlyArray<ReadonlyArray<File>> => {
  if (length === 0) return [[]];

  const shorter = fileLists(length - 1);

  return [
    ...shorter,
    ...shorter
      .filter((files) => files.length === length - 1)
      .flatMap((files) =>
        SECONDS.map((seconds) => files.concat([{ name: `file-${String(files.length)}`, seconds }])),
      ),
  ];
};

const LISTS = fileLists(6);

const COUNTS = [1, 2, 3, 4] as const;

describe("splitBySeconds", () => {
  it("puts every file in exactly one shard", () => {
    for (const files of LISTS) {
      for (const count of COUNTS) {
        const shards = splitBySeconds(files, count, timed);

        expect(shards).toHaveLength(count);
        expect(
          shards
            .flat()
            .map((file) => file.name)
            .toSorted(),
        ).toEqual(files.map((file) => file.name).toSorted());
      }
    }
  });

  it("keeps any two shards within the slowest file of each other", () => {
    for (const files of LISTS) {
      for (const count of COUNTS) {
        const totals = splitBySeconds(files, count, timed).map(total);
        const slowest = Math.max(0, ...files.map((file) => file.seconds));

        expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(slowest);
      }
    }
  });

  it("splits the same way whatever order the files come in", () => {
    for (const files of LISTS) {
      for (const count of COUNTS) {
        expect(splitBySeconds(files.toReversed(), count, timed)).toEqual(
          splitBySeconds(files, count, timed),
        );
      }
    }
  });

  it("spreads slow files over the shards before it fills any", () => {
    const files = [
      { name: "a", seconds: 100 },
      { name: "b", seconds: 90 },
      { name: "c", seconds: 30 },
      { name: "d", seconds: 20 },
      { name: "e", seconds: 1 },
    ];

    expect(splitBySeconds(files, 2, timed).map((shard) => shard.map((file) => file.name))).toEqual([
      ["a", "d", "e"],
      ["b", "c"],
    ]);
  });
});
