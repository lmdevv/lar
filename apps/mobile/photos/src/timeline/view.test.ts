import { blocksBetween } from "@lar-media/photos-core/places";
import {
  after,
  collection,
  edited,
  happenings,
  loadedWhole,
  photo,
  portion,
  share,
  shares,
  worldFrom,
} from "@lar-media/photos-core/testing/collections";
import type { World } from "@lar-media/photos-core/testing/collections";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { cellAt, cornerOf, cornerOfPhoto, runBetween, sideOf, stepOf } from "./grid";
import type { GridMonth } from "./grid";
import { LEAST_SIZE } from "./density";
import { contentWidthOf, followScroll } from "./follow-scroll";
import type { ScrollFollower } from "./follow-scroll";
import { lastTop, monthAt, nextView } from "./view";
import type { Place } from "@lar-media/photos-core/places";
import type { Given, Pinched, View, ViewEvent } from "./view";

/** A device: its scroll view, and the bars over it. */
type Room = Omit<Given, "months" | "tiles">;

const room: fc.Arbitrary<Room> = fc.record({
  ruling: fc.record({
    width: fc.integer({ min: 320, max: 1400 }),
    columns: fc.integer({ min: 2, max: 14 }),
    heading: fc.integer({ min: 40, max: 90 }),
  }),
  height: fc.integer({ min: 400, max: 1300 }),
  bar: fc.integer({ min: 60, max: 110 }),
  foot: fc.integer({ min: 0, max: 90 }),
});

/** The most a jump is off by, so the scroll view goes to the same place twice. */
const NUDGE = 0.011;

/** How far above the first photo the large title has the scroll view. */
const TITLE = 52;

/** The pixel of a phone with three to a point. */
const PIXEL = 1 / 3;

/**
 * The timeline on a scroll view that does what iOS's does, in the order React Native has it: it goes
 * where a jump sends it while its content is still the last one, then the content gets its size, and
 * then it goes along with a view of it that moved. Each time it moves it sends an event, which the
 * timeline hears later.
 */
class Phone {
  view: View;
  offset: number;
  readonly scroll = followScroll();
  private room: Room;
  /** What the scroll view shows, which the timeline is ahead of until `mount`. */
  private mounted: View;
  private sent: ReadonlyArray<Parameters<ScrollFollower["read"]>[0]> = [];
  private when = 0;

  constructor(world: World, on: Room) {
    this.room = on;
    this.offset = -on.bar - TITLE;

    const view = nextView(null, {
      kind: "changed",
      given: { ...on, months: world.months, tiles: world.tiles },
      seen: this.scroll.seen(),
    });

    if (view === null) throw new Error("A measured screen has a view");

    this.view = view;
    this.mounted = view;
    this.scroll.show(view);
  }

  /** Works out the view after all of `events`, as React does with those of one moment. */
  commit(...events: ReadonlyArray<ViewEvent>): void {
    this.view = events.reduce((view, event) => nextView(view, event) ?? view, this.view);
    this.scroll.show(this.view);
  }

  /** Brings the view to the screen. */
  mount(): void {
    const was = this.mounted;

    if (this.view.jumps !== was.jumps) this.moveTo(this.view.sentTo ?? this.offset);

    this.mounted = this.view;

    // Content that got shorter pulls the scroll view up to its end.
    if (this.offset > lastTop(this.mounted)) this.moveTo(lastTop(this.mounted));

    if (this.mounted.jumps === was.jumps && this.mounted.shift !== was.shift) {
      this.moveTo(this.offset + this.mounted.shift - was.shift);
    }
  }

  /** Moves the scroll view, which sends an event of it. */
  moveTo(top: number, past = 1000): void {
    this.offset = top;
    this.when += past;

    const width = Math.fround(Math.round(contentWidthOf(this.mounted) / PIXEL) * PIXEL);

    this.sent = [...this.sent, { y: top, width, when: this.when }];
  }

  /** Has the timeline hear of every event on its way. */
  hear(): void {
    const { sent } = this;

    this.sent = [];

    for (const event of sent) {
      const speed = this.scroll.read(event);

      if (speed !== null) this.commit({ kind: "scrolled", seen: this.scroll.seen(), speed });
    }
  }

  /** A jump to `place`, as the timeline is told of it. */
  jump(place: Place): ViewEvent {
    return { kind: "jumped", place, seen: this.scroll.seen() };
  }

  /** Goes on until the screen shows the view and the timeline has heard of all there was. */
  settle(): void {
    for (let turn = 0; this.mounted !== this.view || this.sent.length > 0; turn += 1) {
      if (turn > 20) throw new Error("The timeline does not come to rest");

      this.mount();
      this.hear();
    }
  }

  tell(...events: ReadonlyArray<ViewEvent>): void {
    this.commit(...events);
    this.settle();
  }

  shows(world: World, on: Partial<Room> = {}, pinched: Pinched | null = null): ViewEvent {
    this.room = { ...this.room, ...on };

    return {
      kind: "changed",
      given: { ...this.room, months: world.months, tiles: world.tiles },
      seen: this.scroll.seen(),
      pinched,
    };
  }

  /** Has the photo in sight that is a share of the way through those loaded, if there are any. */
  reveals(at: number): ViewEvent {
    const spots = this.view.grid.blocks.flatMap(({ month, tiles }) =>
      tiles.map(({ id }) => ({ id, month })),
    );

    return {
      kind: "revealed",
      photo: spots[Math.floor(at * (spots.length - 1))] ?? { id: "none", month: "2026-12" },
      seen: this.scroll.seen(),
    };
  }

  /** Scrolls there at `pace` points per second, or at once and then rests. */
  scrollTo(top: number, pace = 0): void {
    const to = Math.min(lastTop(this.view), Math.max(-this.room.bar - TITLE, top));

    this.moveTo(to, pace === 0 ? 1000 : Math.max(1, (Math.abs(to - this.offset) / pace) * 1000));
    this.hear();
    this.settle();
  }

  /** Scrolls a share of the way down. */
  scrollBy(part: number): void {
    const { bar } = this.room;

    this.scrollTo(-bar + part * (lastTop(this.view) + bar));
  }

  /** Whether the photos around where the scroll view is are drawn. */
  isDrawn(): boolean {
    const { band, given } = this.view;

    return band.from <= this.offset && band.to >= this.offset + given.height;
  }

  /** The furthest the scroll view goes with what it shows. */
  furthest(): number {
    return lastTop(this.mounted);
  }

  isAtEdge(): boolean {
    return this.offset <= -this.room.bar + 1 || this.offset >= lastTop(this.view) - 1;
  }

  /** The months between the bars. */
  months(): ReadonlyArray<GridMonth> {
    const { grid, given } = this.view;

    return blocksBetween(grid, this.offset + given.bar, this.offset + given.height - given.foot);
  }

  /** The loaded photos between the bars, and where each is on the screen. */
  sight(): ReadonlyMap<string, { readonly left: number; readonly top: number }> {
    const { grid, given } = this.view;
    const from = this.offset + given.bar;
    const to = this.offset + given.height - given.foot;

    return new Map(
      grid.blocks.flatMap((block) => {
        const { start, end } = runBetween(block, grid.ruling, from, to);

        return block.tiles.slice(start, end).map(({ id }, at) => {
          const { left, top } = cornerOf(start + at, grid.ruling);

          return [id, { left, top: block.top + top - this.offset }] as const;
        });
      }),
    );
  }
}

/** Whether two places are the same to the eye. Two jumps to one place differ by a bit. */
const near = (one: number, other: number): boolean => Math.abs(one - other) < 0.05;

/** A timeline a person scrolled some way down, with some of its photos loaded. */
const scene = fc
  .record({ whole: collection, loaded: shares, on: room, at: share })
  .map(({ whole, loaded, on, at }) => {
    const world = worldFrom(whole, loaded);

    const scrolled = (): Phone => {
      const phone = new Phone(world, on);

      phone.scrollBy(at);

      return phone;
    };

    return {
      world,
      // A new one each time it is read, since a run changes it, and the next one starts afresh.
      get phone() {
        return scrolled();
      },
      scrolled,
      on,
    };
  });

const arrivals = fc.array(share, { minLength: 1, maxLength: 6 });

/** The world with a photo more, taken a share of the way through its time. */
const withOneMore = (world: World, at: number, name: string): World => {
  const newest = Date.UTC(2026, 11, 28);
  const oldest = Date.UTC(2026, 3, 1);

  return edited(world, [
    {
      kind: "add",
      tile: photo({ id: name, takenAt: Math.round(newest - at * (newest - oldest)) }),
    },
  ]);
};

/** A month of photos that are there whoever asks, by their names. */
const monthOf = (month: string, count: number) => ({
  month,
  tiles: Array.from({ length: count }, (_, index) =>
    photo({ id: `${month}-${index}`, takenAt: Date.parse(`${month}-28`) - index }),
  ),
});

/** Three months: the newest and the oldest with this many photos, and one far longer than a screen. */
const threeMonths = (newest: number, oldest: number): World =>
  worldFrom([monthOf("2026-12", newest), monthOf("2026-11", 300), monthOf("2026-10", oldest)], [1]);

const totalOf = ({ months }: World): number => months.reduce((sum, { count }) => sum + count, 0);

describe("the timeline's view", () => {
  it("moves no photo a person looks at, down or across, for ones that arrive", () => {
    fc.assert(
      fc.property(scene, arrivals, ({ world, phone }, more) => {
        let known = world;

        if (phone.isAtEdge()) return;

        for (const [index, at] of more.entries()) {
          const before = phone.sight();

          // How many photos a month has that is still loading is not known to the photo.
          if (phone.months().some(({ done }) => !done)) return;

          known = withOneMore(known, at, `new-${index}`);
          phone.tell(phone.shows(known));

          const now = phone.sight();

          for (const [id, { left, top }] of before) {
            expect(now.get(id)?.left).toBeCloseTo(left, 4);
            expect(now.get(id)?.top).toBeCloseTo(top, 4);
          }
        }
      }),
      { numRuns: 300 },
    );
  });

  it("shows what arrived once its month is out of sight, or the newest photos are in it", () => {
    fc.assert(
      fc.property(scene, arrivals, ({ world, phone }, more) => {
        const now = more.reduce(
          (last, at, index) => withOneMore(last, at, `new-${index}`),
          loadedWhole(world),
        );

        phone.tell(phone.shows(loadedWhole(world)));
        phone.tell(phone.shows(now));

        const { grid } = phone.view;
        const sight = phone.months();

        // What still waits is of a month in sight.
        for (const block of grid.blocks) {
          if (block.loaded > block.tiles.length) expect(sight).toContain(block);
        }

        phone.scrollBy(0);
        expect(phone.view.grid.isHolding).toBe(false);
        expect(phone.view.grid.count).toBe(totalOf(now));
      }),
    );
  });

  it("shows the ones that arrive at once to a person at the newest photos", () => {
    fc.assert(
      fc.property(scene, arrivals, ({ world, phone, on }, more) => {
        phone.scrollTo(-on.bar - TITLE);

        const at = phone.offset;

        const now = more.reduce(
          (last, when, index) => withOneMore(last, when, `new-${index}`),
          loadedWhole(world),
        );

        phone.tell(phone.shows(now));
        expect(phone.offset).toBe(at);
        expect(phone.view.grid.count).toBe(totalOf(now));
      }),
    );
  });

  it("stays with the photos in sight when some leave, change their date, or load", () => {
    fc.assert(
      fc.property(scene, happenings, ({ world, phone }, story) => {
        let now = world;

        for (const [index, happening] of story.entries()) {
          const before = phone.sight();
          const wasAtEdge = phone.isAtEdge();

          now = after(now, happening, index);
          phone.tell(phone.shows(now));

          const next = phone.sight();
          const left = [...before].filter(([id]) => next.has(id));

          if (left.length === 0 || wasAtEdge || phone.isAtEdge()) continue;

          expect(left.some(([id, { top }]) => near(next.get(id)?.top ?? 0, top))).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("stays with the only photo in sight when its date moves it to the month above", () => {
    const world = worldFrom(
      [
        monthOf("2026-12", 1),
        monthOf("2026-11", 1),
        monthOf("2026-10", 1),
        monthOf("2026-09", 1),
        monthOf("2026-08", 5),
      ],
      [1, 1],
    );

    const phone = new Phone(world, {
      ruling: { width: 320, columns: 3, heading: 40 },
      height: 400,
      bar: 60,
      foot: 0,
    });

    phone.scrollBy(0.3);

    const before = phone.sight();

    expect([...before.keys()]).toEqual(["2026-11-0"]);

    phone.tell(
      phone.shows(
        edited(world, [
          {
            kind: "redate",
            month: "2026-11",
            id: "2026-11-0",
            takenAt: Date.parse("2026-12-10"),
          },
        ]),
      ),
    );
    expect(phone.sight().get("2026-11-0")?.top).toBeCloseTo(before.get("2026-11-0")?.top ?? 0, 4);
  });

  it("comes to the same for changes told of together as one by one", () => {
    fc.assert(
      fc.property(scene, share, share, ({ world, phone, scrolled }, one, other) => {
        const twin = scrolled();
        const next = withOneMore(world, one, "one");
        const last = withOneMore(next, other, "other");
        phone.tell(phone.shows(next));
        phone.tell(phone.shows(last));
        twin.tell(twin.shows(next), twin.shows(last));
        expect(twin.view.grid.blocks).toEqual(phone.view.grid.blocks);
        expect(near(twin.offset, phone.offset)).toBe(true);
      }),
    );
  });

  it("comes back to the same photos when a device is turned back and forth", () => {
    fc.assert(
      fc.property(scene, fc.array(room, { minLength: 1, maxLength: 5 }), (given, others) => {
        const { world, phone, on } = given;
        const start = phone.offset;
        const before = phone.sight();

        if (phone.isAtEdge()) return;

        for (const other of others) {
          const width = on.ruling.width + other.ruling.width;

          phone.tell(phone.shows(world, { ...other, ruling: { ...other.ruling, width } }));
          // The scroll view moves a little by itself as the bars change.
          phone.scrollTo(phone.offset);
        }

        phone.tell(phone.shows(world, on));

        if (before.size > 0) expect(Math.abs(phone.offset - start)).toBeLessThan(0.51);
      }),
    );
  });

  it("starts from what is in sight now once the person took hold of it", () => {
    const tiles = Array.from({ length: 900 }, (_, index) =>
      photo({ id: `${index}`, takenAt: Date.UTC(2026, 11, 28) - index * 60_000 }),
    );

    const world = worldFrom([{ month: "2026-12", tiles }], [1]);

    const phone = new Phone(world, {
      ruling: { width: 390, columns: 3, heading: 50 },
      height: 844,
      bar: 100,
      foot: 80,
    });

    phone.tell(phone.jump({ month: "2026-12", share: 0.5 }));
    phone.tell(phone.shows(world, { ruling: { width: 844, columns: 7, heading: 50 } }));
    expect(phone.view.before).not.toBeNull();
    phone.tell({ kind: "taken" });
    expect([phone.view.before, phone.view.aim]).toEqual([null, null]);
  });

  it("starts from the first photo in sight on a screen of another width", () => {
    fc.assert(
      fc.property(scene, room, ({ world, phone }, other) => {
        const whole = loadedWhole(world);

        phone.tell(phone.shows(whole));

        const [first] = phone.sight().keys();

        if (phone.isAtEdge() || first === undefined) return;

        phone.tell(phone.shows(whole, other));

        if (phone.isAtEdge()) return;

        expect([...phone.sight().keys()]).toContain(first);
      }),
    );
  });

  it("goes to its first photo on a new grid wherever the scroll view went by itself meanwhile", () => {
    fc.assert(
      fc.property(
        scene,
        room,
        fc.integer({ min: -90, max: 90 }),
        ({ world, phone, on }, other, by) => {
          const whole = loadedWhole(world);

          phone.tell(phone.shows(whole));

          const [first] = phone.sight().keys();

          if (phone.isAtEdge() || first === undefined) return;

          const { offset } = phone;
          const width = on.ruling.width + other.ruling.width;

          phone.commit(phone.shows(whole, { ...other, ruling: { ...other.ruling, width } }));

          // The photo can stand where it did in the new grid, which moves nothing then.
          if (near(phone.view.top, offset)) return;

          // The bars change with a turn, and the scroll view moves with them before the new grid is
          // there. It is not where the grid's place was worked out from, so it can't go along to it.
          phone.moveTo(Math.min(phone.furthest(), phone.offset + by));
          phone.settle();

          if (phone.isAtEdge()) return;

          expect([...phone.sight().keys()]).toContain(first);
        },
      ),
    );
  });

  it("keeps the photo between the fingers there when a pinch changes the columns", () => {
    fc.assert(
      fc.property(
        scene,
        fc.integer({ min: 2, max: 14 }),
        portion,
        portion,
        ({ world, phone, on }, columns, across, down) => {
          const pinched = {
            x: across * on.ruling.width,
            y: on.bar + down * (on.height - on.bar - on.foot),
          };

          const under = cellAt(phone.view.grid, pinched.x, phone.offset + pinched.y);

          if (under === null) throw new Error("There is a photo near any point");

          /** How far below the start of that photo the fingers are, in photos. */
          const into = (): number => {
            const { grid } = phone.view;
            const block = grid.blocks.find(({ month }) => month === under.month);
            const top = (block?.top ?? 0) + cornerOf(under.index, grid.ruling).top;

            return (phone.offset + pinched.y - top) / stepOf(grid.ruling);
          };

          const before = into();

          phone.tell(phone.shows(world, { ruling: { ...on.ruling, columns } }, pinched));

          if (phone.isAtEdge()) return;

          // It is moved by half a point at least.
          expect(Math.abs(into() - before) * stepOf(phone.view.grid.ruling)).toBeLessThan(0.55);
        },
      ),
    );
  });

  it("draws the photos that fill the screen however small the fingers make them", () => {
    fc.assert(
      fc.property(
        scene,
        fc.integer({ min: 2, max: 14 }),
        portion,
        portion,
        (given, columns, x, y) => {
          const { world, phone, on } = given;
          const pinched = { x: x * on.ruling.width, y: y * on.height };

          phone.tell(phone.shows(world, { ruling: { ...on.ruling, columns } }, pinched));

          // The point between the fingers stays there as the rest goes toward it.
          const { band } = phone.view;
          const at = phone.offset + pinched.y;

          if (columns === on.ruling.columns) return;

          expect(band.from).toBeLessThanOrEqual(at - pinched.y / LEAST_SIZE);
          expect(band.to).toBeGreaterThanOrEqual(at + (on.height - pinched.y) / LEAST_SIZE);
        },
      ),
    );
  });

  it("puts any month right below the header, loaded or not, each time it is asked to", () => {
    fc.assert(
      fc.property(scene, share, ({ world, phone, on }, which) => {
        const { blocks } = phone.view.grid;
        const month = blocks[Math.floor(which * (blocks.length - 1))]?.month ?? "";
        const jump = () => phone.jump({ month, share: 0 });

        phone.tell(jump());

        const top = blocks.find((block) => block.month === month)?.top ?? 0;

        expect(phone.offset).toBeCloseTo(Math.min(lastTop(phone.view), top - on.bar), 6);
        expect(blocks[monthAt(phone.view, phone.offset)]?.month).toBe(month);

        const sentTo = phone.view.sentTo;

        phone.tell(jump());
        expect(phone.view.sentTo).not.toBe(sentTo);

        // What loads there does not move it.
        const at = phone.offset;

        phone.tell(phone.shows(loadedWhole(world)));
        expect(phone.offset).toBeCloseTo(at, 6);
      }),
    );
  });

  it("has a photo all in sight once it is open over the grid, and stays when it was", () => {
    fc.assert(
      fc.property(scene, share, ({ phone, on }, which) => {
        const tiles = phone.view.grid.blocks.flatMap(({ month, tiles: held }) =>
          held.map(({ id }) => ({ id, month })),
        );

        const one = tiles[Math.floor(which * (tiles.length - 1))];

        const side = sideOf(phone.view.grid.ruling);

        // A square larger than the room between the bars has no place to be all in sight.
        if (one === undefined || side + 1 > on.height - on.bar - on.foot) return;

        const reveal = (): void =>
          phone.tell({ kind: "revealed", photo: one, seen: phone.scroll.seen() });

        const top = (): number => (cornerOfPhoto(phone.view.grid, one)?.top ?? 0) - phone.offset;

        const from = phone.offset;

        reveal();
        expect(top()).toBeGreaterThanOrEqual(on.bar - NUDGE);
        expect(top() + side).toBeLessThanOrEqual(on.height - on.foot + NUDGE);

        // One that was out of sight comes to the middle, as far as the grid goes there.
        if (phone.offset !== from && phone.offset > -on.bar && phone.offset < lastTop(phone.view)) {
          expect(top() + side / 2).toBeCloseTo((on.bar + on.height - on.foot) / 2, 0);
        }

        const at = phone.offset;

        reveal();
        expect(phone.offset).toBeCloseTo(at, 6);
      }),
    );
  });

  it("knows a change that a jump overtook does not say where the person is", () => {
    fc.assert(
      fc.property(scene, share, ({ world, phone }, which) => {
        const { blocks } = phone.view.grid;
        const month = blocks[Math.floor(which * (blocks.length - 1))]?.month ?? "";
        const stale = phone.shows(loadedWhole(world));

        phone.tell(phone.jump({ month, share: 0 }), stale);

        const block = phone.view.grid.blocks.find((each) => each.month === month);

        expect(phone.offset).toBeCloseTo(
          Math.min(lastTop(phone.view), (block?.top ?? 0) - phone.view.given.bar),
          1,
        );
      }),
    );
  });

  it("knows a scroll that a jump, a pinch, a turn, or an open photo overtook is not where the person is", () => {
    fc.assert(
      fc.property(
        scene,
        share,
        share,
        room,
        happenings,
        ({ world, phone, on }, from, to, ...on2) => {
          const [other, story] = on2;
          const middle = { x: on.ruling.width / 2, y: on.height / 2 };
          const columns = on.ruling.columns + 1;
          const width = on.ruling.width + other.ruling.width;
          const { blocks } = phone.view.grid;
          const month = blocks[Math.floor(to * (blocks.length - 1))]?.month ?? "";

          const overtakes: ReadonlyArray<() => ViewEvent> = [
            () => phone.jump({ month, share: to }),
            () => phone.shows(world, { ruling: { ...on.ruling, columns } }, middle),
            () => phone.shows(world, { ...other, ruling: { ...other.ruling, width } }),
            () => phone.reveals(to),
          ];

          // The photos moved some times before, so that the events are of any frame.
          for (const [index, happening] of story.entries()) {
            phone.tell(phone.shows(after(world, happening, index)));
          }

          for (const overtake of overtakes) {
            const before = phone.view.jumps;

            phone.scrollBy(0.5);
            phone.moveTo(from * lastTop(phone.view), 16);
            phone.commit(overtake());

            const { view } = phone;

            if (view.jumps === before) return;

            phone.hear();
            expect(phone.view).toBe(view);
            phone.mount();
            phone.hear();
            expect(phone.view).toBe(view);
            expect(near(phone.offset, view.top)).toBe(true);
          }
        },
      ),
    );
  });

  it("knows an event sent ahead of a long drag, a resize, or many swipes is not of where that ended", () => {
    const on = { ruling: { width: 390, columns: 3, heading: 50 }, height: 844, bar: 100, foot: 80 };
    const world = threeMonths(3, 4);

    const moves: ReadonlyArray<(phone: Phone, move: number) => ViewEvent> = [
      (phone, move) => phone.jump({ month: "2026-11", share: move / 50 }),
      // A window that grows by a pixel at a time.
      (phone, move) => phone.shows(world, { ruling: { ...on.ruling, width: 390 + move * PIXEL } }),
      // A person who swipes from photo to photo over the grid, each out of sight of the last one.
      (phone, move) => phone.reveals(move % 2 === 0 ? 0.3 : 0.7),
    ];

    for (const event of moves) {
      for (let many = 1; many <= 40; many += 1) {
        const phone = new Phone(world, on);

        phone.scrollTo(4000);
        phone.commit(phone.jump({ month: "2026-11", share: 0.5 }));
        phone.mount();
        // The first event that says the width from after the jump.
        phone.moveTo(phone.offset + 10, 16);

        const before = phone.view.moves;

        for (let move = 1; move <= many; move += 1) phone.commit(event(phone, move));

        const { view } = phone;

        phone.hear();
        expect(phone.view).toBe(view);
        expect(phone.scroll.seen()).toMatchObject({ isHeard: false, move: before });
        phone.settle();
        expect(near(phone.offset, view.top)).toBe(true);
        // The event of a jump says the width the content had ahead of it, and the next one its own.
        phone.moveTo(phone.offset - 10, 16);
        phone.hear();
        expect(phone.scroll.seen()).toMatchObject({ isHeard: true, move: phone.view.moves });
      }
    }
  });

  it("gives the content the screen's width after a turn that moves nothing else", () => {
    const on = { ruling: { width: 390, columns: 3, heading: 50 }, height: 844, bar: 100, foot: 80 };
    const world = threeMonths(3, 4);
    const phone = new Phone(world, on);

    for (const width of [844, 390, 844]) {
      phone.tell(phone.shows(world, { ruling: { ...on.ruling, width } }));
      expect(contentWidthOf(phone.view)).toBeGreaterThan(width - 4);
      expect(contentWidthOf(phone.view)).toBeLessThanOrEqual(width);
    }
  });

  it("gives the content its whole width again once the scroll view was heard from", () => {
    fc.assert(
      fc.property(scene, fc.array(share, { maxLength: 60 }), ({ phone, on }, places) => {
        const { blocks } = phone.view.grid;

        for (const at of places) {
          const month = blocks[Math.floor(at * (blocks.length - 1))]?.month ?? "";

          phone.tell(phone.jump({ month, share: at }));
        }

        // An event of a jump says the width the content had ahead of it, so a few are in use.
        expect(contentWidthOf(phone.view)).toBeGreaterThan(on.ruling.width - 4);
      }),
    );
  });

  it("goes where a jump sends it though photos arrive before or after, unseen yet", () => {
    fc.assert(
      fc.property(scene, arrivals, arrivals, share, ({ world, scrolled }, early, late, to) => {
        const phone = scrolled();
        let now = loadedWhole(world);

        const add = (ats: ReadonlyArray<number>, name: string): void => {
          for (const [index, at] of ats.entries()) {
            now = withOneMore(now, at, `${name}-${index}`);
            phone.commit(phone.shows(now));
          }
        };

        phone.tell(phone.shows(now));
        add(early, "early");

        const { blocks } = phone.view.grid;
        const month = blocks[Math.floor(to * (blocks.length - 1))]?.month ?? "";

        phone.commit(phone.jump({ month, share: 0 }));

        // The end is as far as it goes, and stays there when photos come after it.
        if (phone.view.top >= lastTop(phone.view) - 1) return;

        add(late, "late");
        phone.settle();

        const { grid, given } = phone.view;
        const top = (grid.blocks.find((block) => block.month === month)?.top ?? 0) - given.bar;

        expect(phone.offset).toBeCloseTo(top, 1);
      }),
    );
  });

  it("knows where the person is after any order of scrolls, changes, and their events", () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant("scroll"), at: share }),
      fc.record({ kind: fc.constant("jump"), at: share }),
      fc.record({ kind: fc.constant("reveal"), at: share }),
      fc.record({ kind: fc.constant("add"), at: share }),
      fc.record({ kind: fc.constant("pinch"), at: share }),
      fc.record({ kind: fc.constant("turn"), at: share }),
      fc.record({ kind: fc.constant("mount"), at: share }),
      fc.record({ kind: fc.constant("hear"), at: share }),
    );

    fc.assert(
      fc.property(scene, fc.array(step, { maxLength: 60 }), ({ world, scrolled, on }, steps) => {
        const phone = scrolled();
        let now = world;

        for (const [index, { kind, at }] of steps.entries()) {
          if (kind === "scroll") phone.moveTo(at * phone.furthest(), 16);
          else if (kind === "mount") phone.mount();
          else if (kind === "hear") phone.hear();
          else if (kind === "reveal") phone.commit(phone.reveals(at));
          else if (kind === "add") {
            now = withOneMore(now, at, `new-${index}`);
            phone.commit(phone.shows(now));
          } else if (kind === "jump") {
            const { blocks } = phone.view.grid;
            const month = blocks[Math.floor(at * (blocks.length - 1))]?.month ?? "";

            phone.commit(phone.jump({ month, share: at }));
          } else if (kind === "turn") {
            const width = 320 + Math.round(at * 900);

            phone.commit(
              phone.shows(now, { ruling: { ...on.ruling, width }, height: 1500 - width }),
            );
          } else {
            const columns = 2 + Math.floor(at * 12);
            const middle = { x: at * on.ruling.width, y: at * on.height };

            phone.commit(phone.shows(now, { ruling: { ...on.ruling, columns } }, middle));
          }
        }

        phone.settle();

        const { at, jumps } = phone.scroll.seen();

        expect(jumps).toBe(phone.view.jumps);
        expect(near(at + phone.view.shift, phone.offset)).toBe(true);
        expect(phone.isDrawn()).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("tells two grids of one height apart, whose photos stand elsewhere", () => {
    const phone = new Phone(threeMonths(3, 4), {
      ruling: { width: 390, columns: 3, heading: 50 },
      height: 844,
      bar: 100,
      foot: 80,
    });

    phone.scrollTo(4000);

    const { height } = phone.view.grid;

    phone.moveTo(4010, 16);
    // A row more over the sight, and a row less under it.
    phone.commit(phone.shows(threeMonths(4, 3)));
    expect(phone.view.grid.height).toBe(height);
    expect(phone.view.shift).not.toBe(0);
    phone.hear();
    expect(phone.scroll.seen().at).toBe(4010);
    phone.mount();
    phone.hear();
    expect(phone.scroll.seen().at).toBeCloseTo(4010, 6);
  });

  it("is at the newest photos before the scroll view said anything", () => {
    fc.assert(
      fc.property(scene, room, share, ({ world, on }, other, at) => {
        const arrived = withOneMore(loadedWhole(world), at, "new");
        const phone = new Phone(loadedWhole(world), on);

        phone.commit(phone.shows(arrived));
        expect(phone.view.grid.count).toBe(totalOf(arrived));
        phone.commit(phone.shows(arrived, other));
        expect([phone.view.sentTo, phone.view.before]).toEqual([null, null]);
      }),
    );
  });

  it("shows what waited with a jump that leaves its month", () => {
    fc.assert(
      fc.property(scene, arrivals, ({ world, phone }, more) => {
        const whole = loadedWhole(world);

        const now = more.reduce((last, at, index) => withOneMore(last, at, `new-${index}`), whole);

        phone.tell(phone.shows(whole));
        phone.tell(phone.shows(now));
        phone.commit(phone.jump({ month: "9999-99", share: 0 }));
        expect(phone.view.grid.isHolding).toBe(false);
        expect(phone.view.grid.count).toBe(totalOf(now));
      }),
    );
  });

  it("is the same view for the same photos and room", () => {
    fc.assert(
      fc.property(scene, ({ world, phone }) => {
        const { view } = phone;

        phone.commit(phone.shows(world));
        expect(phone.view).toBe(view);
      }),
    );
  });

  it("draws the photos around the view after any scroll, jump, or change", () => {
    fc.assert(
      fc.property(scene, share, fc.integer({ min: 0, max: 9000 }), ({ world, phone }, to, pace) => {
        expect(phone.isDrawn()).toBe(true);
        phone.tell(phone.shows(loadedWhole(world)));
        expect(phone.isDrawn()).toBe(true);
        phone.scrollTo(to * lastTop(phone.view), pace);
        expect(phone.isDrawn()).toBe(true);
        phone.tell(phone.jump({ month: "0000-00", share: 1 }));
        expect(phone.isDrawn()).toBe(true);
      }),
    );
  });
});
