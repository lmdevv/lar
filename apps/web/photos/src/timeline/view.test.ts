import { blocksBetween, endOf, placeAt, topOfPlace } from "@lar-media/photos-core/places";
import {
  after,
  anyOrder,
  collection,
  edited,
  happenings,
  inOrder,
  loadedTo,
  loadedWhole,
  pageWidth,
  photo,
  share,
  shares,
  worldFrom,
} from "@lar-media/photos-core/testing/collections";
import type { World } from "@lar-media/photos-core/testing/collections";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { bandHolds, lastTop, nextView } from "./view";
import type { View } from "./view";
import { anchorAt, findTile, waitsBetween, wantsBetween } from "./viewport";

const HEIGHT = 800;

const shownWith = (view: View | null, world: World, width: number, picking = false): View => {
  const { months, order, tiles } = world;

  const next = nextView(view, {
    kind: "changed",
    months,
    tiles,
    width,
    height: HEIGHT,
    top: view?.top ?? 0,
    picking,
    order,
  });

  if (next === null) throw new Error("A measured page has a view");

  return next;
};

const told = (view: View, event: Parameters<typeof nextView>[1]): View =>
  nextView(view, event) ?? view;

/** The view once the person scrolled a share of the way down. */
const scrolledTo = (view: View, part: number): View => {
  const top = Math.round(part * lastTop(view));

  return { ...told(view, { kind: "scrolled", top }), top };
};

/** The photos in view and where each is. */
const seenIn = ({ layout, top }: View) => anchorAt(layout, top, top + HEIGHT).photos;

/** Where every photo that has a row is, from the top of the view. */
const placesIn = ({ layout, top }: View) =>
  new Map(
    layout.blocks.flatMap((block) =>
      block.rows.flatMap((row) =>
        row.boxes.map((box, index) => [
          block.tiles[row.first + index]?.id,
          { ...box, height: row.height, top: block.top + row.photoTop - top },
        ]),
      ),
    ),
  );

/** How far each photo that was in view, and is still there, went. */
const wentFrom = (seen: ReturnType<typeof seenIn>, view: View): ReadonlyArray<number> =>
  seen.flatMap(({ offset, ...spot }) => {
    const found = findTile(view.layout, spot);

    return found === null ? [] : [found.block.top + found.row.photoTop - view.top - offset];
  });

const median = (values: ReadonlyArray<number>): number =>
  values.toSorted((one, other) => one - other)[Math.floor((values.length - 1) / 2)] ?? 0;

/** The most a photo moves when a row of its month is filled anew. */
const ONE_ROW = 260;

const atEnd = (view: View): boolean => view.top === 0 || view.top === lastTop(view);

/** A collection in either order, and the page it is on. */
const scene = fc
  .record({
    made: collection,
    order: anyOrder,
    before: shares,
    later: fc.array(shares, { minLength: 1, maxLength: 4 }),
    width: pageWidth,
    at: share,
  })
  .map(({ made, order, before, later, width, at }) => ({
    whole: inOrder(made, order),
    order,
    before,
    later,
    width,
    at,
  }));

describe("the timeline's view", () => {
  it("keeps the photos a person looks at in place while months load", () => {
    fc.assert(
      fc.property(scene, ({ whole, order, before, later, width, at }) => {
        let view = scrolledTo(shownWith(null, worldFrom(whole, before, order), width), at);
        let loaded = before;

        for (const more of later) {
          const seen = seenIn(view);

          // Months only gain photos, as a person's page only loads.
          loaded = loaded.map((had, index) => Math.max(had, more[index] ?? 0));
          view = shownWith(view, worldFrom(whole, loaded, order), width);

          if (seen.length === 0 || atEnd(view)) return;

          const went = wentFrom(seen, view);

          // Loaded rows never change, so the photos of a month go together, and most of them stay.
          expect(went.filter((by) => by === 0).length).toBeGreaterThan(0);
          expect(Math.abs(median(went))).toBeLessThanOrEqual(ONE_ROW);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("follows most of the photos in view when some arrive, leave, or change their date", () => {
    fc.assert(
      fc.property(scene, happenings, ({ whole, order, before, width, at }, story) => {
        let world = worldFrom(whole, before, order);
        let view = scrolledTo(shownWith(null, world, width), at);

        for (const [index, happening] of story.entries()) {
          const seen = seenIn(view);
          const top = view.top;

          world = after(world, happening, index);

          view = shownWith(view, world, width);

          const went = wentFrom(seen, view);

          if (top > 0 && went.length > 0 && !atEnd(view)) {
            expect(went).toContain(0);
            expect(Math.abs(median(went))).toBeLessThanOrEqual(ONE_ROW);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it("moves no photo in view for one that arrives while some are selected", () => {
    const month = "2024-07";
    const newest = Date.parse("2024-07-28T00:00:00Z");
    const edge = fc.integer({ min: 1, max: 9 });
    const sizes = fc.array(fc.tuple(edge, edge), { minLength: 60, maxLength: 60 });
    const arrivals = fc.array(fc.integer({ min: -80, max: 10 }), { minLength: 1, maxLength: 6 });

    fc.assert(
      fc.property(sizes, pageWidth, share, share, arrivals, (all, width, at, part, hours) => {
        const tiles = all.map(([wide, high], index) =>
          photo({ id: `${index}`, takenAt: newest - index * 3_600_000, width: wide, height: high }),
        );

        let world = worldFrom([{ month, tiles }], [part]);
        let view = scrolledTo(shownWith(null, world, width), at);

        for (const [index, later] of [...hours, 24 * 10].entries()) {
          const seen = seenIn(view);
          const were = placesIn(view);
          const takenAt = newest + later * 3_600_000 + 1;

          world = edited(world, [{ kind: "add", tile: photo({ id: `new-${index}`, takenAt }) }]);
          view = shownWith(view, world, width, true);

          const now = placesIn(view);

          for (const { id } of seen) expect(now.get(id)).toEqual(were.get(id));

          // The count is of the photos the page shows or still has to load.
          const block = view.layout.blocks.find((each) => each.month === month);
          const total = world.months.find((each) => each.month === month)?.count ?? 0;
          const out = (block?.loaded ?? 0) - (block?.tiles.length ?? 0);

          expect(block?.count).toBe(total - out);

          // The first look past the loaded part asks for more than is loaded, those kept out too.
          const end = (block?.top ?? 0) + (block?.rowsEnd ?? 0);
          const want = wantsBetween(view.layout, end, end + 1).find((each) => each.month === month);

          if (block?.done === false) expect(want?.count).toBeGreaterThan(block.loaded);
        }

        // All of it shows once nothing is selected.
        const loaded = loadedWhole(world);

        view = shownWith(view, loaded, width, true);
        view = shownWith(view, loaded, width);
        expect(view.layout.count).toBe(all.length + hours.length + 1);
      }),
    );
  });

  it("shows the rest of a month as it loads while some are selected, photos of one moment too", () => {
    const month = "2024-07";

    const tiles = Array.from({ length: 60 }, (_, index) =>
      photo({
        id: `${100 + index}`,
        takenAt: Date.parse("2024-07-28T00:00:00Z") - Math.floor(index / 7) * 3_600_000,
        tie: String(9999 - index),
      }),
    );

    let world = worldFrom([{ month, tiles }], [0.1]);
    let view = shownWith(null, world, 1200);

    for (const count of [17, 31, 60]) {
      world = loadedTo(world, month, count);
      view = shownWith(view, world, 1200, true);
      expect(view.layout.blocks[0]?.tiles).toEqual(tiles.slice(0, count));
    }
  });

  it("does not follow the first photo in view when its date changes alone", () => {
    const month = "2024-07";

    const tiles = Array.from({ length: 400 }, (_, index) =>
      photo({ id: `${index}`, takenAt: Date.parse("2024-07-28T00:00:00Z") - index * 3_600_000 }),
    );

    const world = worldFrom([{ month, tiles }], [1]);
    const view = scrolledTo(shownWith(null, world, 1200), 0.4);
    const seen = seenIn(view);
    const [first, ...others] = seen;

    if (first === undefined) throw new Error("No photo is in view");

    const takenAt = tiles[380]?.takenAt ?? 0;

    const moved = shownWith(
      view,
      edited(world, [{ kind: "redate", month, id: first.id, takenAt }]),
      1200,
    );

    const still = new Set(seenIn(moved).map(({ id }) => id));

    expect(still.has(first.id)).toBe(false);
    // Those of the last row may be pushed out by one photo.
    expect(others.filter(({ id }) => still.has(id)).length).toBeGreaterThan(others.length * 0.7);
  });

  it("holds the place a person jumped to until its photos are loaded, and those from then on", () => {
    fc.assert(
      fc.property(
        scene,
        share,
        happenings,
        ({ whole, order, before, later, width, at }, into, story) => {
          let world = worldFrom(whole, before, order);
          let view = shownWith(null, world, width);
          const place = placeAt(view.layout, at * view.layout.height);

          if (place === null) return;

          const aimed = { ...place, share: into };

          view = told(view, { kind: "jumped", place: aimed });

          for (const more of later) {
            const { held } = view;

            view = told(view, { kind: "scrolled", top: view.top });
            world = worldFrom(whole, more, order);
            view = shownWith(view, world, width);

            if (held !== null) {
              expect(view.top).toBe(Math.min(lastTop(view), topOfPlace(view.layout, aimed)));
            }

            expect(
              view.held === null || waitsBetween(view.layout, view.top, view.top + HEIGHT),
            ).toBe(true);
          }

          world = loadedWhole(world);
          view = shownWith(view, world, width);
          expect(view.held).toBeNull();

          for (const [index, happening] of story.entries()) {
            const seen = seenIn(view);
            const { top } = view;

            world = after(world, happening, index);
            view = shownWith(view, world, width);

            const went = wentFrom(seen, view);

            if (top > 0 && went.length > 0 && !atEnd(view)) expect(went).toContain(0);
          }
        },
      ),
    );
  });

  it("goes to the end of a list whose months are only known as it loads", () => {
    fc.assert(
      fc.property(scene, fc.integer({ min: 1, max: 40 }), ({ whole, order, width, at }, page) => {
        const all = whole.flatMap(({ tiles }) => tiles);

        /** The list with its first photos loaded, whose last month has more unless that is all. */
        const upTo = (count: number): World => {
          const held = new Set(all.slice(0, count));

          const months = whole
            .map(({ month, tiles }) => ({
              month,
              tiles: tiles.filter((tile) => held.has(tile)),
            }))
            .filter(({ tiles }) => tiles.length > 0);

          const last = months.at(-1);
          const isDone = count >= all.length;

          return {
            ...worldFrom(months, [], order),
            months: months.map(({ month, tiles }) => ({
              month,
              count: tiles.length + (month === last?.month && !isDone ? 1 : 0),
            })),
            tiles: new Map(
              months.map(({ month, tiles }) => [
                month,
                { tiles, done: isDone || month !== last?.month },
              ]),
            ),
          };
        };

        let count = page;
        let view = scrolledTo(shownWith(null, upTo(count), width), at);

        view = told(view, { kind: "jumped", place: endOf(order) });

        while (count < all.length) {
          const last = view.layout.blocks.at(-1);
          const wants = wantsBetween(view.layout, view.band.from, view.band.to);

          // Until it is there, it asks for more than there is.
          expect(
            wants.some(({ month, count: wanted }) => month === last?.month && wanted > last.loaded),
          ).toBe(true);
          count += page;
          view = shownWith(view, upTo(count), width);
        }

        expect(view.top).toBe(lastTop(view));
        expect(view.layout.count).toBe(all.length);
        expect(view.held).toBeNull();
      }),
    );
  });

  it("lets go of a jump once the person scrolls away", () => {
    fc.assert(
      fc.property(scene, ({ whole, order, width, at }) => {
        const view = shownWith(null, worldFrom(whole, [], order), width);
        const place = placeAt(view.layout, at * view.layout.height);

        if (place === null) return;

        const jumped = told(view, { kind: "jumped", place });

        expect(jumped.held).toEqual(place);
        expect(told(jumped, { kind: "scrolled", top: jumped.top + 30 }).held).toBeNull();
      }),
    );
  });

  it("comes back to the same place when a phone is turned back and forth", () => {
    fc.assert(
      fc.property(
        scene,
        fc.array(pageWidth, { minLength: 1, maxLength: 6 }),
        ({ whole, order, before, width, at }, widths) => {
          const world = worldFrom(whole, before, order);
          const start = scrolledTo(shownWith(null, world, width), at);
          let view = start;

          for (const other of widths) {
            view = shownWith(view, world, other);
            // The browser reports the move the timeline made itself.
            view = told(view, { kind: "scrolled", top: view.top });
          }

          view = shownWith(view, world, width);

          if (seenIn(start).length > 0) expect(view.top).toBe(start.top);
        },
      ),
    );
  });

  it("draws the rows around the view after any scroll, jump, or change", () => {
    fc.assert(
      fc.property(scene, share, ({ whole, order, before, later, width, at }, to) => {
        let view = scrolledTo(shownWith(null, worldFrom(whole, before, order), width), at);

        expect(bandHolds(view, view.top)).toBe(true);

        view = shownWith(view, worldFrom(whole, later[0] ?? [], order), width);
        expect(bandHolds(view, view.top)).toBe(true);

        view = told(view, { kind: "shown", top: Math.round(to * lastTop(view)) });
        expect(bandHolds(view, view.top)).toBe(true);
      }),
    );
  });

  it("asks for what is missing until everything in the band is loaded, and keeps asking for that", () => {
    fc.assert(
      fc.property(scene, fc.integer({ min: 1, max: 25 }), ({ whole, order, width, at }, page) => {
        let world = worldFrom(whole, [], order);
        let view = shownWith(null, world, width);

        view = told(view, {
          kind: "jumped",
          place: { month: whole[0]?.month ?? "", share: at },
        });

        const all = whole.reduce((sum, month) => sum + month.tiles.length, 0);

        for (let loads = 0; loads <= all + whole.length; loads += 1) {
          const wants = wantsBetween(view.layout, view.band.from, view.band.to);
          const had = (month: string): number => world.tiles.get(month)?.tiles.length ?? 0;
          const due = wants.find(({ month, count }) => count > had(month));

          if (due === undefined) {
            expect(waitsBetween(view.layout, view.band.from, view.band.to)).toBe(false);

            expect(wants.map(({ month }) => month)).toEqual(
              blocksBetween(view.layout, view.band.from, view.band.to).map(({ month }) => month),
            );

            return;
          }

          world = loadedTo(world, due.month, had(due.month) + page);
          view = shownWith(view, world, width);
        }

        throw new Error("Still asking after everything loaded");
      }),
    );
  });
});
