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
  portion,
  shares,
  worldFrom,
} from "@lar-media/photos-core/testing/collections";
import type { World } from "@lar-media/photos-core/testing/collections";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  AROUND,
  REACH,
  beside,
  headingBy,
  isAtPhoto,
  mayPlay,
  nextStrip,
  openStrip,
} from "./strip";
import type { Heading, Listed, Strip, StripEvent } from "./strip";

const listedIn = ({ months, tiles, order }: World): Listed => ({ months, tiles, order });

const idsOf = (world: World): ReadonlyArray<string> => photosOf(world).map(({ tile }) => tile.id);

/** A scroll view of the strip's pages, which goes where a jump sends it, and loads what it asks. */
class Phone {
  strip: Strip;
  /** The slot the scroll view shows. */
  slot: number;
  world: World;

  constructor(world: World, id: string) {
    const at = photosOf(world).find(({ tile }) => tile.id === id)?.tile;

    if (at === undefined) throw new Error("The opened photo is in the list");

    this.world = world;
    this.strip = openStrip(listedIn(world), at);
    this.slot = this.strip.sentTo;
  }

  private tell(event: StripEvent): void {
    const { jumps } = this.strip;

    this.strip = nextStrip(this.strip, event);

    if (this.strip.jumps !== jumps) this.slot = this.strip.sentTo;
  }

  become(world: World, isAtRest: boolean): void {
    this.world = world;
    this.tell({ kind: "changed", listed: listedIn(world), isAtRest });
  }

  /** Loads all the strip asks for, until it asks for no more. */
  load(): void {
    for (let round = 0; round < 50; round += 1) {
      const short = this.strip.wants.filter(({ month, count }) => {
        const held = this.world.tiles.get(month);

        return held === undefined || (!held.done && held.tiles.length < count);
      });

      if (short.length === 0) return;

      this.become(
        short.reduce((world, { month, count }) => loadedTo(world, month, count), this.world),
        true,
      );
    }

    throw new Error("The strip asks for more without end");
  }

  /** Swipes `by` pages on, as far as the scroll view goes. */
  swipe(by: number): void {
    this.slot = Math.min(this.strip.slots - 1, Math.max(0, this.slot + by));
    this.tell({ kind: "moved", to: this.slot });
  }

  /** A finger comes down `part` of a page past the slot the scroll view shows. */
  hold(part = 0): void {
    this.tell({ kind: "held", at: this.slot + part });
  }

  rest(): void {
    this.tell({ kind: "rested" });
  }

  /** Turns the screen, whose scroll view begins at its first page. */
  turn(): void {
    this.slot = 0;
    this.tell({ kind: "turned" });
  }

  /** The photo in the middle of the screen; null while there is none yet. */
  get shown(): string | null {
    return this.strip.pages.find(({ slot }) => slot === this.slot)?.tile.id ?? null;
  }
}

/** One swipe or several fast ones. */
const swipes = fc.integer({ min: -4, max: 4 });

describe("the photos side by side", () => {
  it("goes through every photo of the list once and in order", () => {
    fc.assert(
      fc.property(collection, anyOrder, shares, (made, order, loaded) => {
        const world = worldFrom(inOrder(made, order), loaded, order);
        const ids = idsOf(world);
        const phone = new Phone(loadedTo(world, world.months[0]?.month ?? "", 60), ids[0] ?? "");
        const seen: Array<string | null> = [];

        for (const _ of ids) {
          phone.load();
          phone.rest();
          seen.push(phone.shown);
          phone.swipe(1);
        }

        expect(seen).toEqual(ids);
        phone.rest();
        expect(phone.shown).toBe(ids.at(-1));
        expect(phone.slot).toBe(phone.strip.slots - 1);
      }),
    );
  });

  it("comes to the photo as many places on as there were swipes, however fast", () => {
    fc.assert(
      fc.property(
        collection,
        anyOrder,
        portion,
        fc.array(fc.tuple(swipes, fc.boolean()), { maxLength: 12 }),
        (made, order, start, moves) => {
          const world = loadedWhole(worldFrom(inOrder(made, order), [], order));
          const ids = idsOf(world);
          let at = Math.floor(start * ids.length);
          const phone = new Phone(world, ids[at] ?? "");

          for (const [by, doesRest] of moves) {
            // The scroll view ends where the list does, once it has rested.
            const reached = Math.min(phone.strip.slots - 1, Math.max(0, phone.slot + by));

            at += reached - phone.slot;
            phone.swipe(by);

            if (doesRest) phone.rest();

            expect(phone.shown).toBe(ids[at]);
            expect(phone.strip.at.id).toBe(ids[at]);
          }
        },
      ),
    );
  });

  it("keeps the photo on the screen while others come, go, and load", () => {
    fc.assert(
      fc.property(
        collection,
        anyOrder,
        shares,
        portion,
        happenings,
        fc.boolean(),
        (made, order, loaded, start, all, isAtRest) => {
          const world = worldFrom(inOrder(made, order), loaded, order);
          const ids = idsOf(world);
          const phone = new Phone(world, ids[Math.floor(start * ids.length)] ?? "");
          const { shown } = phone;

          for (const [index, happening] of all.entries()) {
            phone.become(after(phone.world, happening, index), isAtRest);
            expect(phone.shown).toBe(shown);
          }

          phone.become(loadedWhole(phone.world), true);
          expect(phone.shown).toBe(shown);

          // Beside it are the photos the list has there now.
          const now = photosOf(phone.world).map(({ tile }) => tile);
          const { at } = phone.strip;

          const isLater = (one: typeof at): boolean =>
            one.takenAt === at.takenAt ? one.tie > at.tie : one.takenAt > at.takenAt;

          const others = now.filter(({ id }) => id !== at.id);
          const first = others.filter((one) => isLater(one) === (order === "newest"));
          const last = others.filter((one) => isLater(one) !== (order === "newest"));

          expect(phone.strip.pages.map(({ tile }) => tile.id)).toEqual(
            [...first.slice(-AROUND), at, ...last.slice(0, AROUND)].map(({ id }) => id),
          );
          expect(beside(phone.strip, "before")?.id).toBe(first.at(-1)?.id);
          expect(beside(phone.strip, "after")?.id).toBe(last[0]?.id);
        },
      ),
    );
  });

  it("moves nothing by itself while a finger or a swipe does", () => {
    fc.assert(
      fc.property(collection, shares, portion, happenings, (made, loaded, start, all) => {
        const world = worldFrom(made, loaded);
        const ids = idsOf(world);
        const phone = new Phone(world, ids[Math.floor(start * ids.length)] ?? "");

        for (const [index, happening] of all.entries()) {
          phone.become(after(phone.world, happening, index), false);
          expect(phone.strip.jumps).toBe(0);
        }
      }),
    );
  });
});

const placesOf = ({ strip }: Phone): ReadonlyArray<string> =>
  strip.pages.map(({ slot, tile }) => `${slot} ${tile.id}`);

describe("the page under a finger", () => {
  it("stays as it is and where it is, whatever becomes of the list, until the pages rest", () => {
    const what = fc.array(fc.tuple(happenings, fc.integer({ min: -1, max: 1 })), { maxLength: 4 });
    const part = fc.constantFrom(-0.4, 0, 0.3);

    fc.assert(
      fc.property(collection, anyOrder, portion, part, what, (made, order, start, from, all) => {
        const world = loadedWhole(worldFrom(inOrder(made, order), [], order));
        const ids = idsOf(world);
        const phone = new Phone(world, ids[Math.floor(start * ids.length)] ?? "");

        phone.hold(from);

        const { held } = phone.strip;
        let count = 0;

        expect(held).toContainEqual({ slot: phone.slot, tile: phone.strip.at });

        const check = (last: Strip): void => {
          const { pages } = phone.strip;
          const names = pages.map(({ tile }) => tile.id);
          const before = last.pages.map(({ tile }) => tile.id);

          // The very tiles, as another one would draw another picture under the finger.
          for (const page of held) expect(pages).toContain(page);

          expect(new Set(names).size).toBe(names.length);

          for (const [index, page] of pages.entries()) {
            expect(page.slot).toBeGreaterThan(pages[index - 1]?.slot ?? -1);
          }

          // What was before or after them still is, so iOS moves no view past them.
          for (const { tile } of held) {
            const isBefore = (list: ReadonlyArray<string>, id: string): boolean =>
              list.indexOf(id) < list.indexOf(tile.id);

            for (const id of names.filter((name) => before.includes(name))) {
              expect(isBefore(names, id)).toBe(isBefore(before, id));
            }
          }
        };

        for (const [some, by] of all) {
          for (const happening of some) {
            const last = phone.strip;

            phone.become(after(phone.world, happening, count), false);
            count += 1;
            check(last);
          }

          // No further than the finger that began there gets.
          const last = phone.strip;
          const near = held.some(({ slot }) => slot === phone.slot + by);

          if (near) phone.swipe(by);

          check(last);
        }

        phone.become(loadedWhole(phone.world), false);

        const { shown } = phone;

        phone.rest();
        expect(phone.strip.held).toEqual([]);
        expect(phone.shown).toBe(shown);

        // It lets go of them for good: all is as in a viewer that never had a finger on it.
        const now = photosOf(phone.world).find(({ tile }) => tile.id === shown)?.tile;

        if (now !== undefined) {
          expect(phone.strip.pages.map(({ tile }) => tile)).toEqual(
            openStrip(listedIn(phone.world), now).pages.map(({ tile }) => tile),
          );
        }
      }),
    );
  });

  it("stays when its photo is deleted elsewhere, and is swiped away from", () => {
    const world = loadedWhole(long(9));
    const phone = new Phone(world, "2024-07/4");

    phone.hold();
    phone.become(edited(world, [{ kind: "remove", month: "2024-07", id: "2024-07/4" }]), false);
    phone.swipe(1);

    expect(phone.shown).toBe("2024-07/5");
    expect(placesOf(phone)).toContain("4 2024-07/4");

    phone.rest();
    expect(phone.shown).toBe("2024-07/5");
    expect(placesOf(phone)).toEqual([
      "2 2024-07/2",
      "3 2024-07/3",
      "4 2024-07/5",
      "5 2024-07/6",
      "6 2024-07/7",
    ]);
  });

  it("is as the list has it again after the finger went away from it and back", () => {
    const world = loadedWhole(long(9, 3));
    const phone = new Phone(world, "2024-07/4");
    const takenAt = Date.parse("2024-08-01T00:00:00Z");
    const id = "2024-07/4";

    phone.hold();
    phone.become(edited(world, [{ kind: "redate", month: "2024-07", id, takenAt }]), false);
    phone.swipe(1);
    phone.swipe(-1);
    phone.rest();

    expect(phone.shown).toBe(id);
    expect(phone.strip.at.takenAt).toBe(takenAt);
    expect(beside(phone.strip, "before")?.id).toBe("2024-08/2");
  });

  it("may play until the pages rest, and so may that in the middle", () => {
    const phone = new Phone(loadedWhole(long(9)), "2024-07/4");
    const playing = (): ReadonlyArray<string> => mayPlay(phone.strip).map(({ id }) => id);

    // An arrow key goes on, which holds nothing.
    phone.swipe(1);
    expect(playing()).toEqual(["2024-07/5"]);

    phone.hold(0.3);
    phone.swipe(1);
    expect(new Set(playing())).toEqual(new Set(["2024-07/5", "2024-07/6"]));

    // A key can play it before the pages rest.
    phone.swipe(1);
    expect(playing()).toEqual(["2024-07/7", "2024-07/5", "2024-07/6"]);
    phone.rest();
    expect(playing()).toEqual(["2024-07/7"]);
  });

  it("is two pages while the finger comes down between them", () => {
    const phone = new Phone(loadedWhole(long(9)), "2024-07/4");

    phone.hold(0.3);
    expect(phone.strip.held.map(({ slot }) => slot)).toEqual([4, 5]);
    phone.hold(-0.3);
    expect(phone.strip.held.map(({ slot }) => slot)).toEqual([3, 4]);
    phone.hold();
    expect(phone.strip.held.map(({ slot }) => slot)).toEqual([4]);
  });
});

const DAY = 86_400_000;

const monthWith = (month: string, count: number) => ({
  month,
  tiles: Array.from({ length: count }, (_, at) =>
    photo({
      id: `${month}/${at}`,
      tie: String(99_999 - at),
      takenAt: Date.parse(`${month}-15T00:00:00Z`) + DAY,
    }),
  ),
});

/** A list of `count` photos in one month and `before` ones in the month after it, newer. */
const long = (count: number, before = 0): World =>
  worldFrom(
    [monthWith("2024-08", before), monthWith("2024-07", count)].filter(
      ({ tiles }) => tiles.length > 0,
    ),
    [],
  );

describe("a list longer than a scroll view should be", () => {
  it("stays short however long the list, and still reaches both its ends", () => {
    const phone = new Phone(loadedWhole(long(701)), "2024-07/350");
    const isShort = (): boolean => phone.strip.slots <= 2 * REACH + 1;
    const turns: Array<boolean> = [isShort()];

    const go = (by: number): void => {
      phone.swipe(by);
      phone.rest();
      turns.push(isShort());
    };

    for (let at = 350; at < 700; at += 5) go(5);

    expect(phone.shown).toBe("2024-07/700");
    go(1);
    expect(phone.shown).toBe("2024-07/700");
    expect(phone.slot).toBe(phone.strip.slots - 1);

    for (let at = 700; at > 0; at -= 5) go(-5);

    expect(phone.shown).toBe("2024-07/0");
    expect(phone.slot).toBe(0);
    expect(turns).not.toContain(false);
  });

  it("makes no jump in the middle of a stretch", () => {
    const phone = new Phone(loadedWhole(long(701)), "2024-07/350");

    for (let step = 0; step < 100; step += 1) {
      phone.swipe(1);
      phone.rest();
    }

    expect(phone.strip.jumps).toBe(0);
  });
});

describe("a turned screen", () => {
  it("sends the scroll view to the open photo again", () => {
    const phone = new Phone(loadedWhole(long(9)), "2024-07/4");

    phone.turn();
    expect(phone.shown).toBe("2024-07/4");
  });
});

/** Presses keys while the scroll view is still on its way, and says where each one sends it. */
const press = (phone: Phone, ...keys: ReadonlyArray<number>): ReadonlyArray<number> => {
  let last: Heading | null = null;

  return keys.flatMap((by) => {
    const next: Heading | null = headingBy(phone.strip, last, by);

    last = next ?? last;

    return next === null ? [] : [next.slot];
  });
};

describe("the arrow keys", () => {
  it("turn a page each, however fast they come, and none past the ends", () => {
    const phone = new Phone(loadedWhole(long(9)), "2024-07/4");

    expect(press(phone, 1, 1, 1, -1)).toEqual([5, 6, 7, 6]);
    expect(press(phone, 1, 1, 1, 1, 1, 1, -1)).toEqual([5, 6, 7, 8, 7]);
    expect(press(phone, -1, -1, -1, -1, -1)).toEqual([3, 2, 1, 0]);
  });

  it("count from the photo on the screen once the scroll view was sent elsewhere", () => {
    const phone = new Phone(loadedWhole(long(9)), "2024-07/4");
    const last = headingBy(phone.strip, null, 3);

    phone.turn();
    expect(headingBy(phone.strip, last, 1)?.slot).toBe(5);
  });
});

describe("a photo that is not there", () => {
  it("opens the last photo left when the end of the list went while it was swiped to", () => {
    const world = loadedWhole(long(9));
    const phone = new Phone(world, "2024-07/4");

    phone.become(
      edited(
        world,
        [6, 7, 8].map((at) => ({ kind: "remove", month: "2024-07", id: `2024-07/${at}` })),
      ),
      false,
    );
    phone.swipe(4);
    expect(phone.shown).toBe("2024-07/5");
    phone.rest();
    expect(phone.shown).toBe("2024-07/5");
    expect(phone.slot).toBe(phone.strip.slots - 1);
  });

  it("opens the first photo left when those before it went", () => {
    const world = loadedWhole(long(9));
    const phone = new Phone(world, "2024-07/4");

    phone.become(
      edited(
        world,
        [0, 1, 2].map((at) => ({ kind: "remove", month: "2024-07", id: `2024-07/${at}` })),
      ),
      false,
    );
    phone.swipe(-4);
    expect(phone.shown).toBe("2024-07/3");
    phone.rest();
    expect(phone.slot).toBe(0);
  });

  it("goes along with the open photo to another month, as its date changes", () => {
    const world = loadedWhole(long(9, 3));
    const phone = new Phone(world, "2024-07/4");
    const moved = photo({ id: "2024-07/4", tie: "5", takenAt: Date.parse("2024-08-01T00:00:00Z") });

    phone.become(
      edited(world, [
        { kind: "remove", month: "2024-07", id: "2024-07/4" },
        { kind: "add", tile: moved },
      ]),
      true,
    );

    expect(phone.shown).toBe("2024-07/4");
    expect(phone.strip.at.takenAt).toBe(moved.takenAt);
    expect(beside(phone.strip, "before")?.id).toBe("2024-08/2");
    expect(beside(phone.strip, "after")?.id).toBe("2024-07/0");
    expect(phone.slot).toBe(3);
  });

  it("shows the photo that was opened once it is gone, between those it was between", () => {
    const world = loadedWhole(long(9));
    const phone = new Phone(world, "2024-07/4");

    phone.become(edited(world, [{ kind: "remove", month: "2024-07", id: "2024-07/4" }]), true);

    expect(phone.shown).toBe("2024-07/4");
    expect(beside(phone.strip, "before")?.id).toBe("2024-07/3");
    expect(beside(phone.strip, "after")?.id).toBe("2024-07/5");

    phone.swipe(1);
    phone.rest();
    expect(phone.shown).toBe("2024-07/5");
    expect(beside(phone.strip, "before")?.id).toBe("2024-07/3");
  });

  it("waits on an empty page for a month that is not loaded, and opens its photo then", () => {
    const world = long(9, 3);
    const phone = new Phone(loadedTo(world, "2024-08", 3), "2024-08/2");

    phone.swipe(1);
    phone.rest();
    expect(phone.shown).toBeNull();
    expect(phone.strip.at.id).toBe("2024-08/2");

    phone.load();
    expect(phone.shown).toBe("2024-07/0");
    expect(phone.strip.at.id).toBe("2024-07/0");
  });

  it("stays on that empty page as the pages rest, though a photo before it went", () => {
    const world = loadedTo(long(9, 3), "2024-08", 3);
    const phone = new Phone(world, "2024-08/2");

    phone.swipe(1);
    phone.become(edited(world, [{ kind: "remove", month: "2024-08", id: "2024-08/0" }]), false);
    phone.rest();
    expect(phone.slot).toBe(3);
    expect(phone.shown).toBeNull();
    expect(isAtPhoto(phone.strip)).toBe(false);

    phone.load();
    expect(phone.shown).toBe("2024-07/0");
    expect(isAtPhoto(phone.strip)).toBe(true);
  });

  it("waits for a month before the open one as well", () => {
    const world = long(9, 3);
    const phone = new Phone(loadedTo(world, "2024-07", 9), "2024-07/0");

    phone.swipe(-1);
    phone.rest();
    expect(phone.shown).toBeNull();

    phone.load();
    expect(phone.shown).toBe("2024-08/2");
    expect(phone.strip.at.id).toBe("2024-08/2");
  });

  it("keeps a page for the last photo once that one is gone", () => {
    const world = loadedWhole(long(9));
    const phone = new Phone(world, "2024-07/8");

    phone.become(edited(world, [{ kind: "remove", month: "2024-07", id: "2024-07/8" }]), true);
    phone.rest();
    phone.swipe(0);

    expect(phone.strip.slots).toBe(9);
    expect(phone.shown).toBe("2024-07/8");

    phone.swipe(-1);
    phone.rest();
    expect(phone.shown).toBe("2024-07/7");
    expect(phone.strip.slots).toBe(8);
  });

  it("goes back when the page it waits on turns out to have no photo", () => {
    const world = long(1, 3);
    const phone = new Phone(loadedTo(world, "2024-08", 3), "2024-08/2");

    phone.swipe(1);
    phone.become(
      edited(phone.world, [{ kind: "remove", month: "2024-07", id: "2024-07/0" }]),
      true,
    );

    expect(phone.shown).toBe("2024-08/2");
    expect(phone.slot).toBe(2);
  });
});
