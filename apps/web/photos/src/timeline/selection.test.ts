import * as fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  after,
  anyOrder,
  collection,
  edited,
  happenings,
  inOrder,
  loadedTo,
  loadedWhole,
  photo,
  photosOf,
  pickFrom,
  portion,
  shares,
  worldFrom,
} from "./collections.testing";
import type { World } from "./collections.testing";
import { layoutTimeline } from "./layout";
import type { TimelineLayout } from "./layout";
import { followPhoto, stepFrom } from "./moves";
import {
  NOTHING,
  isPicking,
  pickedAt,
  selectThrough,
  settleSelection,
  togglePhoto,
  wantsOfSelection,
} from "./selection";
import type { Selection } from "./selection";
import { isBefore, isMonthBefore } from "./tile";
import type { Picked } from "./tile";

const WIDTH = 1200;

const ALL = Array.from({ length: 8 }, () => 1);

const layoutOf = (
  { months, order, tiles }: World,
  previous: TimelineLayout | null = null,
  picking = false,
) => layoutTimeline({ months, order, tiles, width: WIDTH, picking }, previous);

/** Any collection in either order, with a share of each month loaded. */
const anyWorld = fc
  .tuple(collection, shares, anyOrder)
  .map(([whole, loaded, order]) => worldFrom(inOrder(whole, order), loaded, order));

/** Every photo loaded in a layout, in order. */
const loadedIn = (layout: TimelineLayout): ReadonlyArray<Picked> =>
  layout.blocks.flatMap(({ month, tiles }) => tiles.map((tile) => ({ ...tile, month })));

const sorted = (ids: Iterable<string>): ReadonlyArray<string> => [...ids].toSorted();

const at = (id: string, month = "2024-07"): Picked => ({ ...photo({ id }), month });

/** A month of photos an hour apart, the first one the newest. */
const monthOf = (month: string, ids: ReadonlyArray<string>) => ({
  month,
  tiles: ids.map((id, index) =>
    photo({ id, takenAt: Date.parse(`${month}-20T12:00:00Z`) - index * 3_600_000 }),
  ),
});

/** July and May on the page, and June between them not loaded. */
const gap = worldFrom(
  [monthOf("2024-07", ["a", "b"]), monthOf("2024-06", ["m", "n"]), monthOf("2024-05", ["c", "d"])],
  [1, 0, 1],
);

const pickedIn = (world: World, id: string): Picked => {
  const found = loadedIn(layoutOf(world)).find((each) => each.id === id);

  if (found === undefined) throw new Error(`${id} is not loaded`);

  return found;
};

const rangeOver = (world: World, start: string, end: string): Selection =>
  selectThrough(
    togglePhoto(NOTHING, pickedIn(world, start)),
    pickedIn(world, end),
    layoutOf(world),
  );

const settled = (selection: Selection, world: World): Selection =>
  settleSelection(selection, layoutOf(world), null);

/** A selection once `world` changed to `later` on the page it was made on. */
const settledFrom = (selection: Selection, world: World, later: World): Selection => {
  const before = layoutOf(world);

  return settleSelection(selection, layoutOf(later, before, true), before);
};

/** The ids of a selection, which must be whole. */
const idsOf = (selection: Selection): ReadonlyArray<string> => {
  if (selection.gathering !== null) throw new Error("A range is still loading");

  return sorted(selection.photos.keys());
};

/** Which photos of a world a selection marks, still loading or not. */
const marksIn = (world: World, { photos }: Selection): ReadonlyArray<string> => {
  const ids = photosOf(world).flatMap(({ tile }) => (photos.has(tile.id) ? [tile.id] : []));

  expect(photos.size).toBe(ids.length);

  return sorted(ids);
};

const withJune = (world: World): World => loadedTo(world, "2024-06", 9);

describe("selecting photos", () => {
  it("picks a photo and lets it go again", () => {
    const picked = togglePhoto(NOTHING, at("a"));

    expect(idsOf(picked)).toEqual(["a"]);
    expect(togglePhoto(picked, at("a"))).toEqual(NOTHING);
  });

  it("selects every photo from one to another, either way round", () => {
    fc.assert(
      fc.property(anyWorld, portion, portion, (whole, one, other) => {
        const layout = layoutOf(loadedWhole(whole));
        const all = loadedIn(layout);
        const [first, last] = [one, other].map((each) => Math.floor(each * all.length));
        const [start, end] = [all[first ?? 0], all[last ?? 0]];

        if (start === undefined || end === undefined) throw new Error("No photo to pick");

        const range = selectThrough(togglePhoto(NOTHING, start), end, layout);
        const [from = 0, to = 0] = [first ?? 0, last ?? 0].toSorted((a, b) => a - b);

        expect(idsOf(range)).toEqual(sorted(all.slice(from, to + 1).map(({ id }) => id)));
      }),
    );
  });

  it("replaces a range with the next one and keeps what was selected before", () => {
    const world = worldFrom([monthOf("2024-07", ["a", "b", "c", "d", "e"])], ALL);
    const layout = layoutOf(world);
    const start = togglePhoto(togglePhoto(NOTHING, pickedIn(world, "a")), pickedIn(world, "c"));
    const longer = selectThrough(start, pickedIn(world, "e"), layout);

    expect(idsOf(longer)).toEqual(["a", "c", "d", "e"]);
    expect(idsOf(selectThrough(longer, pickedIn(world, "d"), layout))).toEqual(["a", "c", "d"]);
  });

  it("selects a range within a month that is loaded in part without the rest of it", () => {
    const world = worldFrom([monthOf("2024-07", ["a", "b", "c", "d"])], [0.75]);
    const range = rangeOver(world, "a", "c");

    expect(idsOf(range)).toEqual(["a", "b", "c"]);
  });
});

/** Shift-click on `id`. */
const through = (world: World, selection: Selection, id: string): Selection =>
  selectThrough(selection, pickedIn(world, id), layoutOf(world));

describe("where a range starts", () => {
  const one = worldFrom([monthOf("2024-07", ["a", "b", "c", "d", "e", "f"])], ALL);

  it("is nowhere once the last photo picked is taken out", () => {
    const out = togglePhoto(rangeOver(one, "a", "d"), pickedIn(one, "b"));

    expect(idsOf(out)).toEqual(["a", "c", "d"]);
    expect(idsOf(through(one, out, "f"))).toEqual(["a", "c", "d", "f"]);
    // A photo that is selected already stays so, and the next range starts there.
    expect(idsOf(through(one, out, "c"))).toEqual(["a", "c", "d"]);
    expect(idsOf(through(one, through(one, out, "c"), "f"))).toEqual(["a", "c", "d", "e", "f"]);
  });

  it("is nowhere once the last photo picked is gone, settled or not", () => {
    const ends = togglePhoto(togglePhoto(NOTHING, pickedIn(one, "a")), pickedIn(one, "e"));
    const gone = edited(one, [{ kind: "remove", month: "2024-07", id: "e" }]);

    expect(idsOf(through(gone, settled(ends, gone), "b"))).toEqual(["a", "b"]);
    expect(idsOf(settled(through(gone, ends, "b"), gone))).toEqual(["a", "b"]);
  });

  it("is nowhere once the last photo picked went to another month", () => {
    const { takenAt } = pickedIn(gap, "d");

    const moved = edited(gap, [{ kind: "redate", month: "2024-07", id: "a", takenAt }]);
    const start = settled(togglePhoto(NOTHING, pickedIn(gap, "a")), moved);

    expect(idsOf(through(moved, start, "c"))).toEqual(["c"]);
  });

  it("is nowhere once the part of the month that is loaded lacks the last photo picked", () => {
    const part = worldFrom([monthOf("2024-07", ["a", "b", "c", "d", "e", "f"])], [0.7]);
    const start = togglePhoto(NOTHING, pickedIn(part, "b"));
    const gone = edited(part, [{ kind: "remove", month: "2024-07", id: "b" }]);

    expect(settled(start, gone)).toEqual(NOTHING);
    expect(idsOf(through(gone, start, "d"))).toEqual(["d"]);
  });

  it("is the photo last picked, in the month it was picked in", () => {
    const july = monthOf("2024-07", ["a", "b", "c", "d", "e", "f"]);
    const world = worldFrom([july, monthOf("2024-06", ["m", "n"])], [0.7, 1]);
    const both = togglePhoto(togglePhoto(NOTHING, pickedIn(world, "a")), pickedIn(world, "b"));
    const takenAt = Date.parse("2024-06-01T00:00:00Z");

    const moved = edited(world, [{ kind: "redate", month: "2024-07", id: "b", takenAt }]);
    const left = settled(both, moved);

    expect(idsOf(left)).toEqual(["a"]);
    expect(left.start).toBeNull();

    // Picked again in June, it stays when the rest of July loads without it.
    const again = settled(through(moved, left, "b"), loadedTo(moved, "2024-07", 9));

    expect(idsOf(again)).toEqual(["a", "b"]);
    expect(again.start).toMatchObject({ month: "2024-06", id: "b", takenAt });
  });

  it("stays while the photo is only not loaded", () => {
    const start = togglePhoto(NOTHING, pickedIn(one, "e"));
    const fewer = loadedTo(one, "2024-07", 3);

    expect(settled(start, fewer)).toBe(start);
    expect(idsOf(settled(through(fewer, start, "b"), one))).toEqual(["b", "c", "d", "e"]);
  });

  it("is nowhere once the last photo picked has another date, in its month or another", () => {
    const start = togglePhoto(NOTHING, pickedIn(one, "a"));
    const takenAt = pickedIn(one, "d").takenAt - 5;
    const moved = edited(one, [{ kind: "redate", month: "2024-07", id: "a", takenAt }]);

    expect(settled(start, moved)).toEqual(NOTHING);
    expect(idsOf(through(moved, start, "e"))).toEqual(["e"]);

    // Its own month is not loaded, and the one it went to is.
    const inMay = pickedIn(gap, "c").takenAt - 5;

    const away = edited(gap, [
      { kind: "unload", month: "2024-07" },
      { kind: "redate", month: "2024-07", id: "a", takenAt: inMay },
    ]);

    const other = togglePhoto(NOTHING, pickedIn(gap, "a"));
    const before = layoutOf(edited(gap, [{ kind: "unload", month: "2024-07" }]));

    expect(settleSelection(other, layoutOf(away, before), before)).toEqual(NOTHING);
    expect(idsOf(through(away, other, "d"))).toEqual(["d"]);
  });
});

describe("a month whose loaded part has only photos that arrived since", () => {
  const july = [monthOf("2024-07", ["a", "b", "c"]), monthOf("2024-06", ["m"])];
  const { takenAt } = pickedIn(worldFrom(july, ALL), "a");

  /** The photo loaded in July goes, and one arrives before it. */
  const replaced = (world: World): World =>
    edited(world, [
      { kind: "add", tile: photo({ id: "new", takenAt: takenAt + 5 }) },
      { kind: "remove", month: "2024-07", id: "a" },
    ]);

  it("keeps a selected photo that is only not loaded", () => {
    const part = loadedTo(worldFrom(july, ALL), "2024-07", 1);
    const start = togglePhoto(NOTHING, pickedIn(worldFrom(july, ALL), "c"));

    expect(idsOf(settledFrom(start, part, replaced(part)))).toEqual(["c"]);
  });

  it("lets go of its last selected photo, and of the rest of a range that it had", () => {
    const part = loadedTo(worldFrom(july, ALL), "2024-07", 1);
    const range = rangeOver(part, "a", "m");

    const emptied = edited(replaced(part), [
      { kind: "remove", month: "2024-07", id: "b" },
      { kind: "remove", month: "2024-07", id: "c" },
    ]);

    expect(range.gathering).not.toBeNull();
    expect(idsOf(settledFrom(range, part, emptied))).toEqual(["m"]);
  });

  it("has a selected photo that gets a date in it let go", () => {
    const whole = worldFrom(july, ALL);
    const start = togglePhoto(togglePhoto(NOTHING, pickedIn(whole, "b")), pickedIn(whole, "m"));

    const emptied = edited(whole, [
      { kind: "unload", month: "2024-07" },
      { kind: "add", tile: photo({ id: "new", takenAt: pickedIn(whole, "m").takenAt + 5 }) },
      { kind: "remove", month: "2024-06", id: "m" },
    ]);

    const before = layoutOf(emptied, layoutOf(whole), true);
    const left = settleSelection(start, before, layoutOf(whole));

    const moved = edited(emptied, [
      { kind: "redate", month: "2024-07", id: "b", takenAt: pickedIn(whole, "m").takenAt },
    ]);

    expect(before.blocks.map(({ month }) => month)).toEqual(["2024-07"]);
    expect(idsOf(left)).toEqual(["b"]);
    expect(settleSelection(left, layoutOf(moved, before, true), before)).toEqual(NOTHING);
  });
});

describe("a selection that is still loading", () => {
  it("says so until it is whole", () => {
    expectTypeOf<Selection>().not.toHaveProperty("ids");

    const range = rangeOver(gap, "a", "c");

    expect(range.gathering).not.toBeNull();
    expect(settled(range, withJune(gap)).gathering).toBeNull();
  });
});

describe("a range across months that are not loaded", () => {
  it("wants the months that are not loaded until it is whole", () => {
    const range = rangeOver(gap, "a", "c");

    expect(range.gathering).not.toBeNull();
    expect(marksIn(gap, range)).toEqual(["a", "b", "c"]);
    expect(wantsOfSelection(range, layoutOf(gap))).toEqual([{ month: "2024-06", count: 2 }]);

    const whole = settled(range, withJune(gap));

    expect(idsOf(whole)).toEqual(["a", "b", "c", "m", "n"]);
    expect(wantsOfSelection(whole, layoutOf(gap))).toEqual([]);
  });

  it("gives way to a shorter one from the same photo", () => {
    const range = rangeOver(gap, "a", "c");
    const shorter = through(gap, range, "b");

    expect(idsOf(shorter)).toEqual(["a", "b"]);
    expect(idsOf(settled(shorter, withJune(gap)))).toEqual(["a", "b"]);
  });

  it("takes no photo that arrives between the ones the person saw", () => {
    const { takenAt } = pickedIn(gap, "b");

    const later = edited(gap, [{ kind: "add", tile: photo({ id: "new", takenAt: takenAt + 5 }) }]);

    expect(idsOf(settled(rangeOver(gap, "a", "c"), withJune(later)))).toEqual([
      "a",
      "b",
      "c",
      "m",
      "n",
    ]);
  });

  it("takes only what was not loaded from a month that was loaded in part", () => {
    const world = worldFrom(
      [
        monthOf("2024-07", ["a", "b"]),
        monthOf("2024-06", ["m", "n", "o", "p"]),
        monthOf("2024-05", ["c", "d"]),
      ],
      [1, 0.5, 1],
    );

    const { takenAt } = pickedIn(world, "n");

    const later = edited(world, [
      { kind: "add", tile: photo({ id: "new", takenAt: takenAt + 5 }) },
      // Seen beyond the range's end, so it is not one of its photos wherever it goes.
      { kind: "redate", month: "2024-05", id: "d", takenAt: takenAt - 5 },
    ]);

    const without = edited(later, [{ kind: "remove", month: "2024-06", id: "n" }]);
    const range = rangeOver(world, "a", "c");

    expect(idsOf(settled(range, withJune(later)))).toEqual(["a", "b", "c", "m", "n", "o", "p"]);
    expect(idsOf(settled(range, withJune(without)))).toEqual(["a", "b", "c", "m", "o", "p"]);
  });

  it("holds a photo taken out and picked again while it loads", () => {
    const start = pickedIn(gap, "a");
    const again = togglePhoto(togglePhoto(rangeOver(gap, "a", "c"), start), start);

    expect(idsOf(settled(again, withJune(gap)))).toEqual(["a", "b", "c", "m", "n"]);
  });

  it("never takes a photo back that was taken out, whatever month it goes to", () => {
    const out = togglePhoto(rangeOver(gap, "a", "c"), pickedIn(gap, "b"));

    const moved = edited(gap, [
      { kind: "redate", month: "2024-07", id: "b", takenAt: Date.parse("2024-06-20T11:30:00Z") },
    ]);

    expect(idsOf(settled(out, withJune(moved)))).toEqual(["a", "c", "m", "n"]);
  });

  it("never takes a photo back whose date changes, though it goes to a month that is waited for", () => {
    const takenAt = Date.parse("2024-06-10T00:00:00Z");
    const moved = edited(gap, [{ kind: "redate", month: "2024-07", id: "a", takenAt }]);
    const range = settled(rangeOver(gap, "a", "c"), withJune(moved));

    expect(idsOf(range)).toEqual(["b", "c", "m", "n"]);
    expect(range.start).toBeNull();
  });

  it("gives way whole to a shorter one once it is loaded", () => {
    const whole = withJune(gap);

    expect(idsOf(through(whole, settled(rangeOver(gap, "a", "c"), whole), "b"))).toEqual([
      "a",
      "b",
    ]);
  });

  it("ends where the person ended it once that photo is gone, or has another date", () => {
    const gone = edited(gap, [{ kind: "remove", month: "2024-05", id: "c" }]);
    const swapped = edited(gap, [{ kind: "swap", month: "2024-05", one: "c", other: "d" }]);
    const range = rangeOver(gap, "a", "c");

    const waiting = settled(range, gone);

    expect(waiting.gathering).not.toBeNull();
    expect(marksIn(gone, waiting)).toEqual(["a", "b"]);
    expect(idsOf(settled(waiting, withJune(gone)))).toEqual(["a", "b", "m", "n"]);
    expect(idsOf(settled(range, withJune(swapped)))).toEqual(["a", "b", "m", "n"]);
  });

  it("starts where the person started it when that month is no longer loaded", () => {
    const start = togglePhoto(NOTHING, pickedIn(gap, "b"));
    const unloaded = edited(gap, [{ kind: "unload", month: "2024-07" }]);
    const range = selectThrough(start, pickedIn(gap, "c"), layoutOf(unloaded));

    expect(range.gathering).not.toBeNull();

    const whole = settled(range, withJune(gap));

    expect(idsOf(whole)).toEqual(["b", "c", "m", "n"]);
  });

  it("keeps the picks made while it loads", () => {
    const range = rangeOver(gap, "a", "c");
    const more = togglePhoto(range, pickedIn(gap, "d"));
    const less = togglePhoto(more, pickedIn(gap, "b"));

    expect(less.gathering).not.toBeNull();
    expect(marksIn(gap, less)).toEqual(["a", "c", "d"]);
    expect(idsOf(settled(less, withJune(gap)))).toEqual(["a", "c", "d", "m", "n"]);
  });

  it("keeps loading while another range is picked, which a third one replaces", () => {
    const range = togglePhoto(rangeOver(gap, "a", "c"), pickedIn(gap, "a"));

    const both = selectThrough(
      togglePhoto(range, pickedIn(gap, "d")),
      pickedIn(gap, "c"),
      layoutOf(gap),
    );

    expect(both.gathering).not.toBeNull();
    expect(idsOf(settled(both, withJune(gap)))).toEqual(["b", "c", "d", "m", "n"]);

    const third = selectThrough(both, pickedIn(gap, "a"), layoutOf(gap));

    expect(idsOf(settled(third, withJune(gap)))).toEqual(["a", "b", "c", "d", "m", "n"]);
  });

  it("tells another range to the same photo from the one that loads", () => {
    const world = worldFrom(
      [
        monthOf("2024-07", ["a", "b"]),
        monthOf("2024-06", ["m", "n"]),
        monthOf("2024-05", ["c", "x", "d"]),
      ],
      [1, 0, 1],
    );

    const more = togglePhoto(rangeOver(world, "a", "c"), pickedIn(world, "d"));
    const both = selectThrough(more, pickedIn(world, "c"), layoutOf(world));

    expect(marksIn(world, both)).toEqual(["a", "b", "c", "d", "x"]);
    expect(idsOf(settled(both, withJune(world)))).toEqual(["a", "b", "c", "d", "m", "n", "x"]);
  });

  it("stays on its way with nothing selected yet, and can be cleared", () => {
    const range = rangeOver(gap, "a", "c");

    const empty = settled(
      range,
      edited(gap, [
        { kind: "remove", month: "2024-07", id: "a" },
        { kind: "remove", month: "2024-07", id: "b" },
        { kind: "remove", month: "2024-05", id: "c" },
      ]),
    );

    expect(empty.photos.size).toBe(0);
    expect(isPicking(empty)).toBe(true);
    expect(isPicking(NOTHING)).toBe(false);
  });

  it("holds exactly the photos picked, whatever happens to the collection meanwhile", () => {
    fc.assert(
      fc.property(
        fc.record({ made: anyWorld, one: portion, other: portion }),
        happenings,
        fc.array(portion, { minLength: 14, maxLength: 14 }),
        portion,
        ({ made, one, other }, story, toggles, last) => {
          const { order } = made;
          let world = made;
          let layout = layoutOf(world);
          const start = pickFrom(loadedIn(layout), one);
          const end = pickFrom(loadedIn(layout), other);

          if (start === undefined || end === undefined) return;

          const all = photosOf(world);

          const [top, bottom] = [start, end].toSorted(
            (a, b) =>
              all.findIndex(({ tile }) => tile.id === a.id) -
              all.findIndex(({ tile }) => tile.id === b.id),
          );

          if (top === undefined || bottom === undefined) return;

          // What the range must be, kept beside it: the photos seen, and the months to come.
          const seen = loadedIn(layout);

          const expected = new Map(
            seen
              .slice(
                seen.findIndex(({ id }) => id === top.id),
                seen.findIndex(({ id }) => id === bottom.id) + 1,
              )
              .map((each) => [each.id, each]),
          );

          // The photos it never takes: those seen outside it, and those taken out.
          const never = new Set(seen.map(({ id }) => id).filter((id) => !expected.has(id)));
          // Where the loaded part of each month to come ended.
          const due = new Map<string, Picked | undefined>();

          for (const { month, done } of layout.blocks) {
            if (
              !done &&
              !isMonthBefore(order, month, top.month) &&
              isMonthBefore(order, month, bottom.month)
            ) {
              due.set(
                month,
                seen.findLast((each) => each.month === month),
              );
            }
          }

          let selection = selectThrough(togglePhoto(NOTHING, start), end, layout);

          let lastPicked: string | null = start.id;

          const holds = (): void => {
            expect([...expected.keys()].filter((id) => !selection.photos.has(id))).toEqual([]);
            expect(selection.photos.size).toBe(expected.size);
            expect(selection.start?.id ?? null).toBe(lastPicked);
          };

          const check = (): void => {
            const next = layoutOf(world, layout, isPicking(selection));
            const had = new Set(selection.photos.keys());
            const waited = new Set(due.keys());

            selection = settleSelection(selection, next, layout);
            layout = next;

            // Nobody picked anything, so only the rest of the range may come.
            for (const picked of selection.photos.values()) {
              if (!had.has(picked.id)) {
                expect(waited.has(picked.month)).toBe(true);
                expect(isBefore(order, top, picked) && isBefore(order, picked, bottom)).toBe(true);
              }
            }

            const doneNow = new Set(world.months.map(({ month }) => month));

            for (const [month, { done }] of world.tiles) if (!done) doneNow.delete(month);

            for (const { month } of world.months)
              if (!world.tiles.has(month)) doneNow.delete(month);

            // One that arrived among the photos on the page is not there to be selected.
            const shown = new Set(loadedIn(layout).map(({ id }) => id));

            // A month that holds nothing but such arrivals has none of its photos left, though the
            // app has not heard yet that it is all loaded.
            const exists = new Set(
              world.months.flatMap(({ month, count }) => {
                const loadedNow = world.tiles.get(month)?.tiles ?? [];

                return count > loadedNow.filter(({ id }) => !shown.has(id)).length ? [month] : [];
              }),
            );

            for (const [id, picked] of expected) {
              const { month, takenAt } = picked;

              const now = [...world.tiles].flatMap(([held, { tiles }]) =>
                tiles.flatMap((tile) =>
                  tile.id === id ? [held === month && tile.takenAt === takenAt] : [],
                ),
              );

              const edge = world.tiles.get(month)?.tiles.at(-1);
              const passed = edge !== undefined && isBefore(order, picked, edge);

              const lost = !exists.has(month) || doneNow.has(month) || passed;

              if (now.length > 0 ? now.includes(false) : lost) {
                expected.delete(id);
                never.add(id);
              }
            }

            for (const [month, edge] of due) {
              if (!exists.has(month)) due.delete(month);
              else if (doneNow.has(month)) {
                due.delete(month);

                for (const tile of world.whole(month)) {
                  const { id } = tile;
                  const inside = isBefore(order, top, tile) && isBefore(order, tile, bottom);
                  const unseen = edge === undefined || isBefore(order, edge, tile);

                  if (inside && unseen && shown.has(id) && !never.has(id)) {
                    expected.set(id, { ...tile, month });
                  }
                }
              }
            }

            if (lastPicked !== null && !expected.has(lastPicked)) lastPicked = null;

            holds();
            expect(selection.gathering === null).toBe(due.size === 0);
          };

          check();

          for (const [index, happening] of story.entries()) {
            world = after(world, happening, index);
            check();

            const toggled = pickFrom(loadedIn(layout), (toggles[index] ?? 0) * 3);

            if (toggled !== undefined) {
              if (expected.delete(toggled.id)) never.add(toggled.id);
              else {
                expected.set(toggled.id, toggled);
                never.delete(toggled.id);
              }

              selection = togglePhoto(selection, toggled);
              lastPicked = expected.has(toggled.id) ? toggled.id : null;
              holds();
            }
          }

          world = loadedWhole(world);
          check();
          expect(selection.gathering).toBeNull();

          // Shift-click: a range from the last photo picked while it is selected, else one photo.
          const listed = loadedIn(layout);
          const to = pickFrom(listed, last);

          if (to === undefined) return;

          const from = listed.findIndex(({ id }) => id === selection.start?.id);
          const toAt = listed.findIndex(({ id }) => id === to.id);

          const added =
            from === -1 ? [to] : listed.slice(Math.min(from, toAt), Math.max(from, toAt) + 1);

          const next = selectThrough(selection, to, layout);
          const outside = listed.filter(({ id }) => next.photos.has(id) && !expected.has(id));

          expect(added.every(({ id }) => next.photos.has(id))).toBe(true);
          expect(outside.every((each) => added.includes(each))).toBe(true);
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("any gestures while the collection changes", () => {
  const gestures = fc.array(
    fc.record({ kind: fc.constantFrom("toggle", "through", "through", "none"), at: portion }),
    { minLength: 15, maxLength: 15 },
  );

  it("select only photos a person chose, and start a range at a selected one", () => {
    fc.assert(
      fc.property(anyWorld, happenings, gestures, (made, story, acts) => {
        let world = made;
        let layout = layoutOf(world);
        let selection: Selection = NOTHING;

        for (const [index, { kind, at: where }] of acts.entries()) {
          const listed = loadedIn(layout);
          const photoOn = pickFrom(listed, where);

          if (photoOn !== undefined && kind !== "none") {
            const { photos, start } = selection;
            const spotAt = listed.indexOf(photoOn);
            const startAt = listed.findIndex(({ id }) => id === start?.id);
            const chosen = new Set([photoOn.id]);

            if (kind === "through" && start !== null) {
              // A start that is not loaded is the only one that has no place in the order.
              const inside = (each: Picked, spot: number): boolean =>
                startAt === -1
                  ? isBefore(made.order, start, each) !== isBefore(made.order, photoOn, each)
                  : spot >= Math.min(startAt, spotAt) && spot <= Math.max(startAt, spotAt);

              for (const [spot, each] of listed.entries())
                if (inside(each, spot)) chosen.add(each.id);
            }

            selection =
              kind === "toggle"
                ? togglePhoto(selection, photoOn)
                : selectThrough(selection, photoOn, layout);

            const added = [...selection.photos.keys()].filter((id) => !photos.has(id));

            expect(added.filter((id) => !chosen.has(id))).toEqual([]);
            expect(selection.photos.has(photoOn.id)).toBe(
              kind === "through" || !photos.has(photoOn.id),
            );
          }

          const { photos, gathering } = selection;
          const happening = story[index];

          if (happening !== undefined) world = after(world, happening, index);

          const next = layoutOf(world, layout, isPicking(selection));

          selection = settleSelection(selection, next, layout);
          layout = next;

          // Every selected photo that is loaded is on the page.
          const shown = new Set(loadedIn(layout).map(({ id }) => id));
          const kept = [...world.tiles.values()].flatMap(({ tiles }) => tiles.map(({ id }) => id));

          expect(kept.filter((id) => selection.photos.has(id) && !shown.has(id))).toEqual([]);

          for (const { id, month } of selection.photos.values()) {
            if (!photos.has(id)) expect(gathering?.waiting.has(month)).toBe(true);
          }

          const { start } = selection;

          if (start !== null) expect(selection.photos.get(start.id)).toBe(start);
        }

        world = loadedWhole(world);
        selection = settled(selection, world);

        const there = new Set(photosOf(world).map(({ tile }) => tile.id));

        expect(idsOf(selection).filter((id) => !there.has(id))).toEqual([]);
      }),
      { numRuns: 400 },
    );
  });
});

describe("the arrow keys", () => {
  it("go through every photo in order, and back", () => {
    fc.assert(
      fc.property(anyWorld, (whole) => {
        const layout = layoutOf(loadedWhole(whole));
        const spots = loadedIn(layout).map(({ month, id }) => ({ month, id }));

        for (const [index, spot] of spots.entries()) {
          expect(stepFrom(layout, spot, "right")).toEqual(spots[index + 1] ?? null);
          expect(stepFrom(layout, spot, "left")).toEqual(spots[index - 1] ?? null);
        }
      }),
      { numRuns: 30 },
    );
  });

  it("go down a row at a time to the last one", () => {
    fc.assert(
      fc.property(anyWorld, (whole) => {
        const layout = layoutOf(loadedWhole(whole));
        const rows = layout.blocks.reduce((sum, block) => sum + block.rows.length, 0);
        const [first] = loadedIn(layout);
        let spot = first === undefined ? null : { month: first.month, id: first.id };
        let steps = 0;

        while (spot !== null) {
          const next = stepFrom(layout, spot, "down");

          spot = next === null ? null : { month: next.month, id: next.id };
          steps += 1;
        }

        expect(steps).toBe(rows);
      }),
    );
  });

  it("stop where the photos are not loaded", () => {
    fc.assert(
      fc.property(anyWorld, (made) => {
        const layout = layoutOf(made);

        for (const { month, rows, tiles, done } of layout.blocks) {
          const last = rows.at(-1);
          const end = last === undefined ? undefined : tiles[last.first + last.boxes.length - 1];

          if (!done && end !== undefined) {
            expect(stepFrom(layout, { month, id: end.id }, "right")).toBeNull();
            expect(stepFrom(layout, { month, id: end.id }, "down")).toBeNull();
          }
        }
      }),
    );
  });
});

describe("the photo with the focus", () => {
  it("stays the same one while it is there, and gives way to a neighbor once it is gone", () => {
    fc.assert(
      fc.property(anyWorld, portion, happenings, (made, one, story) => {
        let world = loadedWhole(made);
        let layout = layoutOf(world);
        const first = pickFrom(loadedIn(layout), one);

        if (first === undefined) return;

        let spot = { month: first.month, id: first.id };

        for (const [index, happening] of story.entries()) {
          // Every photo stays loaded, as the months beside the focus are.
          world = loadedWhole(after(world, happening, index));

          const now = layoutOf(world, layout);
          const order = loadedIn(layout).map(({ id }) => id);
          const here = new Set(loadedIn(now).map(({ id }) => id));
          const next = followPhoto(layout, now, spot);

          if (here.size === 0) return;

          if (next === null) throw new Error("The focus is on no photo");

          expect(here.has(next.id)).toBe(true);

          if (here.has(spot.id)) expect(next.id).toBe(spot.id);
          else {
            // Nothing that was between the two is still there.
            const [from, to] = [order.indexOf(spot.id), order.indexOf(next.id)];
            const between = order.slice(Math.min(from, to) + 1, Math.max(from, to));

            if (to !== -1) expect(between.filter((id) => here.has(id))).toEqual([]);
          }

          spot = next;
          layout = now;
        }
      }),
    );
  });

  it("waits for a photo whose month is not loaded", () => {
    const world = worldFrom([monthOf("2024-07", ["a", "b"])], ALL);
    const unloaded = edited(world, [{ kind: "unload", month: "2024-07" }]);
    const spot = { month: "2024-07", id: "b" };

    expect(followPhoto(layoutOf(world), layoutOf(unloaded), spot)).toBeNull();
    expect(pickedAt(layoutOf(unloaded), spot)).toBeNull();
  });
});

describe("photos of one moment", () => {
  const moment = Date.parse("2026-12-10T00:00:00Z");

  /** Five photos of one time, in the server's order. */
  const burst = worldFrom(
    [
      {
        month: "2026-12",
        tiles: ["a", "b", "c", "d", "e"].map((id, index) =>
          photo({ id, takenAt: moment, tie: String(9 - index) }),
        ),
      },
    ],
    ALL,
  );

  it("are all in a range whose start is not loaded", () => {
    const start = togglePhoto(NOTHING, pickedIn(burst, "e"));
    const part = loadedTo(burst, "2026-12", 3);
    const range = selectThrough(settled(start, part), pickedIn(part, "a"), layoutOf(part));

    expect(range.gathering).not.toBeNull();
    expect(idsOf(settled(range, burst))).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("are in a range between two that are gone", () => {
    const part = loadedTo(burst, "2026-12", 3);
    const start = settled(togglePhoto(NOTHING, pickedIn(burst, "e")), part);
    const range = selectThrough(start, pickedIn(part, "b"), layoutOf(part));

    const without = edited(loadedWhole(burst), [
      { kind: "remove", month: "2026-12", id: "b" },
      { kind: "remove", month: "2026-12", id: "e" },
    ]);

    expect(idsOf(settled(range, without))).toEqual(["c", "d"]);
  });
});
