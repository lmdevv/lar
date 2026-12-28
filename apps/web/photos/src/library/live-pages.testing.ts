import type { PageOf, PageSpan, Watch } from "@lar-media/ui/lib/pages";
import { Schema } from "effect";

import { isNewer } from "@/timeline/tile";
import type { MonthBucket } from "@/timeline/tile";

import { monthOf } from "./neighbors";
import { PhotoId } from "./photo-id";
import type { PhotoRow } from "./row";

/** A ready photo of the person's own, as a list has it. */
export const row = (id: string, takenAt: number, favorite = false): PhotoRow => ({
  id: PhotoId.make(id),
  version: "v",
  takenAt,
  tie: id,
  inVault: true,
  kind: "image",
  width: 4,
  height: 3,
  durationMs: null,
  live: false,
  blur: null,
  favorite,
  state: "ready",
  seals: { thumb: "t", preview: "p" },
});

/** `count` photos a second apart from `start` on, whose ids start with `name`. */
export const rowsFrom = (start: number, count: number, name: string): ReadonlyArray<PhotoRow> =>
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
export const serverOf = (first: ReadonlyArray<PhotoRow>, size: number) => {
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
