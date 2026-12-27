import { Conflict, InvalidArgs } from "@lar-media/contracts/errors";
import type { PageOf, PageSpan, Watch } from "@lar-media/ui/lib/pages";
import { Schema } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isNewer } from "@/timeline/tile";
import type { MonthBucket } from "@/timeline/tile";

import { monthOf } from "./neighbors";
import { shelfList, wholeList } from "./photo-list";
import type { PhotoList } from "./photo-list";
import { PhotoId } from "./photo-id";
import type { PhotoRow } from "./row";

const DAY = 86_400_000;

const JUNE = Date.UTC(2024, 5, 1);

const JULY = Date.UTC(2024, 6, 1);

const row = (id: string, takenAt: number, favorite = false): PhotoRow => ({
  id: PhotoId.make(id),
  version: "v",
  takenAt,
  tie: id,
  inVault: true,
  kind: "image",
  width: 4,
  height: 3,
  durationMs: null,
  blur: null,
  favorite,
  state: "ready",
  seals: { thumb: "t", preview: "p" },
});

const rowsFrom = (start: number, count: number, name: string): ReadonlyArray<PhotoRow> =>
  Array.from({ length: count }, (_, index) => row(`${name}${1000 + index}`, start + index * 1000));

const Place = Schema.fromJsonString(Schema.Struct({ takenAt: Schema.Finite, tie: Schema.String }));

/** A cursor names a place in the order, so it holds though the row it was read from is gone. */
const cursorOf = ({ takenAt, tie }: PhotoRow): string => Schema.encodeSync(Place)({ takenAt, tie });

const isPast = (each: PhotoRow, cursor: string | null): boolean =>
  cursor === null || isNewer(Schema.decodeSync(Place)(cursor), each);

/**
 * A server of live pages, `size` rows each, as the core's paginated queries answer: a cursor is the
 * place of the last row before a page, and a page with an end keeps it as rows come and go.
 */
const serverOf = (first: ReadonlyArray<PhotoRow>, size: number) => {
  const listeners = new Set<() => void>();
  let rows = first;
  let answers = true;
  let version = 0;

  const inOrder = (month: string | null): ReadonlyArray<PhotoRow> =>
    rows
      .filter((each) => month === null || monthOf(each) === month)
      .toSorted((one, other) => (isNewer(one, other) ? -1 : 1));

  const follow = <A>(read: () => A): Watch<A> => {
    let seen = -1;
    let state: ReturnType<Watch<A>["getSnapshot"]> = { status: "loading" };

    return {
      subscribe: (onChange) => {
        listeners.add(onChange);

        return () => listeners.delete(onChange);
      },
      getSnapshot: () => {
        if (answers && seen !== version) {
          seen = version;
          state = { status: "success", data: read() };
        }

        return state;
      },
    };
  };

  const page =
    (month: string | null) =>
    ({ cursor, endCursor }: PageSpan): Watch<PageOf<PhotoRow>> =>
      follow(() => {
        const after = inOrder(month).filter((each) => isPast(each, cursor));

        const held =
          endCursor === undefined
            ? after.slice(0, size)
            : after.filter((each) => !isPast(each, endCursor));

        const last = held.at(-1);

        return {
          page: held,
          isDone: endCursor === undefined && after.length <= size,
          continueCursor: endCursor ?? (last === undefined ? (cursor ?? "") : cursorOf(last)),
        };
      });

  return {
    counts: follow((): ReadonlyArray<MonthBucket> =>
      [...Map.groupBy(inOrder(null), monthOf)].map(([month, { length }]) => ({
        month,
        count: length,
      })),
    ),
    page,
    inOrder,
    /** Changes the rows in one update, and answers while `reachable`. */
    set: (next: ReadonlyArray<PhotoRow>, reachable = true): void => {
      rows = next;
      answers = reachable;
      version += 1;

      for (const listener of listeners) listener();
    },
    listening: () => listeners.size,
  };
};

type PageAnswer = ReturnType<Watch<PageOf<PhotoRow>>["getSnapshot"]>;

const keyOf = ({ cursor, endCursor }: PageSpan): string => `${cursor}..${endCursor}`;

/** Pages that say what the test puts in them, by where each starts and ends. */
const pagesByHand = () => {
  const answers = new Map<string, PageAnswer>();
  const listeners = new Set<() => void>();
  const loading: PageAnswer = { status: "loading" };

  return {
    pageAt: (span: PageSpan): Watch<PageOf<PhotoRow>> => ({
      subscribe: (onChange) => {
        listeners.add(onChange);

        return () => listeners.delete(onChange);
      },
      getSnapshot: () => answers.get(keyOf(span)) ?? loading,
    }),
    answer: (span: PageSpan, data: PageOf<PhotoRow>): void => {
      answers.set(keyOf(span), { status: "success", data });

      for (const listener of listeners) listener();
    },
  };
};

const idsIn = (list: PhotoList, month: string): ReadonlyArray<string> =>
  list
    .getSnapshot()
    .tiles.get(month)
    ?.tiles.map(({ id }) => id) ?? [];

const nothing = (): void => undefined;

/** Months the server refuses to count. */
const failing = (error: Conflict | InvalidArgs): Watch<ReadonlyArray<MonthBucket>> => {
  const state = { status: "error", error, retry: nothing } as const;

  return { subscribe: () => nothing, getSnapshot: () => state };
};

describe("a shelf's photos", () => {
  const photos = [...rowsFrom(JULY, 25, "july"), ...rowsFrom(JUNE, 5, "june")];

  const open = () => {
    const server = serverOf(photos, 10);

    return { server, list: shelfList(server.counts, server.page) };
  };

  it("counts the months, and loads the pages of one until it has what is asked for", () => {
    const { list } = open();
    const stop = list.subscribe(nothing);

    expect(list.getSnapshot().months).toEqual([
      { month: "2024-07", count: 25 },
      { month: "2024-06", count: 5 },
    ]);

    list.want("grid", [{ month: "2024-07", count: 12 }]);
    expect(idsIn(list, "2024-07")).toHaveLength(20);
    expect(list.getSnapshot().tiles.get("2024-07")?.done).toBe(false);
    expect(list.getSnapshot().tiles.has("2024-06")).toBe(false);

    list.want("grid", [{ month: "2024-07", count: 25 }]);
    expect(list.getSnapshot().tiles.get("2024-07")).toMatchObject({ done: true });
    expect(idsIn(list, "2024-07")).toHaveLength(25);
    stop();
  });

  it("loads what the viewer asks for beside what the grid does", () => {
    const { list } = open();
    const stop = list.subscribe(nothing);

    list.want("grid", [{ month: "2024-07", count: 1 }]);
    list.want("viewer", [{ month: "2024-06", count: 1 }]);
    expect([...list.getSnapshot().tiles.keys()]).toEqual(["2024-07", "2024-06"]);
    stop();
  });

  it("keeps the photos on the screen while the server is out of reach, and once it is left", () => {
    const { server, list } = open();
    const stop = list.subscribe(nothing);

    list.want("grid", [{ month: "2024-07", count: 25 }]);
    server.set(photos.slice(1), false);
    expect(idsIn(list, "2024-07")).toHaveLength(25);

    stop();
    expect(server.listening()).toBe(0);
    expect(idsIn(list, "2024-07")).toHaveLength(25);

    server.set(photos.slice(1));

    const again = list.subscribe(nothing);

    expect(idsIn(list, "2024-07")).toHaveLength(24);
    again();
  });

  it("shows a photo once while two pages have it", () => {
    const rows = rowsFrom(JULY, 4, "july").toReversed();
    const { pageAt, answer } = pagesByHand();
    const list = shelfList(serverOf(rows, 10).counts, () => pageAt);
    const stop = list.subscribe(nothing);

    list.want("grid", [{ month: "2024-07", count: 4 }]);
    answer({ cursor: null }, { page: rows.slice(0, 2), isDone: false, continueCursor: "two" });
    // The second photo's date moved it onto the first page, and the second page is not told yet.
    answer({ cursor: "two" }, { page: rows.slice(1), isDone: true, continueCursor: "end" });
    expect(idsIn(list, "2024-07")).toEqual(rows.map(({ id }) => id));
    stop();
  });

  it("keeps a month's photos while a page of it loads again as two", () => {
    const rows = rowsFrom(JULY, 4, "july").toReversed();
    const ids = rows.map(({ id }) => id);
    const { pageAt, answer } = pagesByHand();
    const list = shelfList(serverOf(rows, 10).counts, () => pageAt);
    const stop = list.subscribe(nothing);

    list.want("grid", [{ month: "2024-07", count: 4 }]);
    answer({ cursor: null }, { page: rows, isDone: true, continueCursor: "end" });
    expect(idsIn(list, "2024-07")).toEqual(ids);

    answer(
      { cursor: null },
      {
        page: rows,
        isDone: true,
        continueCursor: "end",
        splitCursor: "half",
        pageStatus: "SplitRequired",
      },
    );
    expect(idsIn(list, "2024-07")).toEqual(ids);

    answer(
      { cursor: null, endCursor: "half" },
      { page: rows.slice(0, 2), isDone: false, continueCursor: "half" },
    );
    expect(idsIn(list, "2024-07")).toEqual(ids);

    answer({ cursor: "half" }, { page: rows.slice(2, 3), isDone: true, continueCursor: "end" });
    expect(idsIn(list, "2024-07")).toEqual(ids.slice(0, 3));
    stop();
  });

  it("tells more places than one list takes from trouble that may pass", () => {
    const { page } = serverOf([], 10);
    const crowded = shelfList(failing(new InvalidArgs({ message: "Name one place" })), page);
    const trouble = shelfList(failing(new Conflict({ message: "Not now" })), page);

    expect(crowded.getSnapshot().failure).toEqual({ kind: "crowded" });
    expect(trouble.getSnapshot().failure).toMatchObject({ kind: "trouble", message: "Not now" });
  });

  it("shows each month's newest photos in order, whatever comes and goes", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant("add" as const), day: fc.integer({ min: 0, max: 59 }) }),
            fc.record({ kind: fc.constant("remove" as const), at: fc.nat() }),
            fc.record({
              kind: fc.constant("want" as const),
              count: fc.integer({ min: 1, max: 40 }),
            }),
          ),
          { maxLength: 30 },
        ),
        (steps) => {
          const { server, list } = open();
          const stop = list.subscribe(nothing);
          let rows: ReadonlyArray<PhotoRow> = photos;

          for (const [index, step] of steps.entries()) {
            if (step.kind === "want") {
              list.want("grid", [
                { month: "2024-07", count: step.count },
                { month: "2024-06", count: step.count },
              ]);
            } else {
              rows =
                step.kind === "add"
                  ? [...rows, row(`new${index}`, JUNE + step.day * DAY)]
                  : rows.filter((_, at) => at !== step.at % Math.max(1, rows.length));

              server.set(rows);
            }

            for (const [month, { tiles, done }] of list.getSnapshot().tiles) {
              const whole = server.inOrder(month).map(({ id }) => id);

              expect(tiles.map(({ id }) => id)).toEqual(whole.slice(0, tiles.length));

              if (done) expect(tiles).toHaveLength(whole.length);
            }
          }

          stop();
        },
      ),
    );
  });
});

describe("one photo that changes", () => {
  it("leaves every other photo the tile it had", () => {
    const photos = rowsFrom(JUNE, 20, "june");
    const server = serverOf(photos, 200);
    const list = wholeList(server.page(null));
    const stop = list.subscribe(nothing);
    const shown = () => list.getSnapshot().tiles.get("2024-06")?.tiles ?? [];
    const before = new Set(shown());

    server.set(photos.map((each, index) => row(each.id, each.takenAt, index === 4)));

    const redrawn = shown().filter((tile) => !before.has(tile));

    expect(shown()).toHaveLength(20);
    expect(redrawn.map(({ favorite }) => favorite)).toEqual([true]);
    stop();
  });
});

describe("the favorites", () => {
  it("tells months as far as it is loaded, and more to come in the last one", () => {
    const server = serverOf([...rowsFrom(JULY, 8, "july"), ...rowsFrom(JUNE, 9, "june")], 10);
    const list = wholeList(server.page(null));
    const stop = list.subscribe(nothing);

    expect(list.getSnapshot().months).toEqual([
      { month: "2024-07", count: 8 },
      { month: "2024-06", count: 3 },
    ]);

    expect(list.getSnapshot().tiles.get("2024-07")?.done).toBe(true);
    expect(list.getSnapshot().tiles.get("2024-06")?.done).toBe(false);

    list.want("grid", [{ month: "2024-06", count: 3 }]);
    expect(list.getSnapshot().months).toEqual([
      { month: "2024-07", count: 8 },
      { month: "2024-06", count: 9 },
    ]);

    expect(list.getSnapshot().tiles.get("2024-06")?.done).toBe(true);
    stop();
  });
});
