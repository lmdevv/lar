import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { handAfter, middleOf, scaleOf } from "./fingers";
import type { Finger, Hand, Point } from "./fingers";

/** Where a finger is on its way, from 0 to 1. */
type Path = (along: number) => Point;

const still =
  (at: Point): Path =>
  () =>
    at;

const line =
  (from: Point, to: Point): Path =>
  (along) => ({
    x: from.x + (to.x - from.x) * along,
    y: from.y + (to.y - from.y) * along,
  });

/** The time between two touches. */
const TOUCH_MS = 8;

/** A hand with one finger that has been at `at` for `past` milliseconds. */
const waiting = (at: Point, past = 1000): Hand | null => handAfter(null, [{ id: 0, ...at }], -past);

/** What the hand does at each of `steps` touches, with a finger on each path. */
const play = (
  paths: ReadonlyArray<Path>,
  steps: number,
  start: Hand | null = null,
): ReadonlyArray<Hand | null> => {
  let hand = start;

  return Array.from({ length: steps + 1 }, (_, step) => {
    hand = handAfter(
      hand,
      paths.map((path, id): Finger => ({ id, ...path(step / steps) })),
      step * TOUCH_MS,
    );

    return hand;
  });
};

/** The same with the first finger there long before the second. */
const playLate = (paths: readonly [Path, Path], steps: number): ReadonlyArray<Hand | null> =>
  play(paths, steps, waiting(paths[0](0)));

const pinches = (hands: ReadonlyArray<Hand | null>): boolean =>
  hands.some((hand) => (hand?.pair?.apart ?? null) !== null);

/** How many times as large the photos are at the end. */
const endOf = (hands: ReadonlyArray<Hand | null>): number => {
  const pair = hands.at(-1)?.pair ?? null;

  return pair === null ? 1 : scaleOf(pair);
};

/** The sides of a phone, and of an iPad. */
const WIDTHS = [402, 834];

const coordinate = fc.integer({ min: 0, max: 1000 });

const point = fc.record({ x: coordinate, y: coordinate });

/** From a slow drag to a flick that is over in four touches. */
const steps = fc.integer({ min: 4, max: 200 });

const angle = fc.integer({ min: 0, max: 359 }).map((degrees) => (degrees * Math.PI) / 180);

const from = ({ x, y }: Point, by: number, towards: number): Point => ({
  x: x + by * Math.cos(towards),
  y: y + by * Math.sin(towards),
});

describe("two fingers on the timeline", () => {
  it("scroll it while a thumb rests at either edge, before or during the scroll", () => {
    for (const width of WIDTHS) {
      for (const x of [6, width - 6]) {
        for (const [start, end] of [
          [700, 200],
          [200, 700],
        ] as const) {
          const scrolls = line({ x: width / 2, y: start }, { x: width / 2, y: end });
          const thumb = still({ x, y: 600 });

          expect(pinches(playLate([thumb, scrolls], 30))).toBe(false);
          expect(pinches(playLate([scrolls, thumb], 30))).toBe(false);
        }
      }
    }
  });

  it("scroll it while a thumb gives way little by little", () => {
    const scrolls = line({ x: 396, y: 700 }, { x: 396, y: 100 });

    // Against the other finger, and a good deal along with it.
    for (const y of [825, 670]) {
      const thumb = line({ x: 396, y: 760 }, { x: 396, y });

      expect(pinches(playLate([thumb, scrolls], 60))).toBe(false);
    }
  });

  it("scroll it while a thumb slips, in line with the other finger", () => {
    const thumb: Point = { x: 396, y: 500 };

    for (const by of [4, 5, 8, -4, -5, -8]) {
      for (const [start, end] of [
        [440, 140],
        [560, 860],
      ] as const) {
        for (const at of [0.05, 0.3, 0.6]) {
          const slips: Path = (along) => (along < at ? thumb : { ...thumb, y: thumb.y + by });

          expect(
            pinches(playLate([slips, line({ x: 396, y: start }, { x: 396, y: end })], 40)),
          ).toBe(false);
        }
      }
    }
  });

  it("scroll it when they go together, and nearer or further apart as they do", () => {
    const up = { x: 150, y: 700 };

    for (const [end, otherEnd] of [
      // Side by side, each a little more to the other one.
      [
        { x: 195, y: 300 },
        { x: 215, y: 290 },
      ],
      [
        { x: 95, y: 300 },
        { x: 315, y: 290 },
      ],
      // One over the other, of which one falls behind.
      [
        { x: 150, y: 300 },
        { x: 150, y: 560 },
      ],
    ] as const) {
      const other = otherEnd.x === 150 ? { x: 150, y: 820 } : { x: 260, y: 690 };

      expect(pinches(play([line(up, end), line(other, otherEnd)], 40))).toBe(false);
      expect(pinches(playLate([line(up, end), line(other, otherEnd)], 40))).toBe(false);
    }
  });

  it("scroll it when they go together and drift towards each other on the way", () => {
    const drifting = [
      line({ x: 160, y: 700 }, { x: 190, y: 300 }),
      line({ x: 260, y: 700 }, { x: 230, y: 300 }),
    ];

    expect(pinches(play(drifting, 80))).toBe(false);
  });

  it("scroll it when they go together so fast that few touches are told, one behind the other", () => {
    const fast = [
      line({ x: 200, y: 700 }, { x: 200, y: 300 }),
      line({ x: 260, y: 500 }, { x: 260, y: 200 }),
    ];

    expect(pinches(play(fast, 2))).toBe(false);
  });

  it("scroll it when one of two that scrolled together stops and the other goes on", () => {
    const both = play(
      [line({ x: 160, y: 700 }, { x: 160, y: 600 }), line({ x: 240, y: 700 }, { x: 240, y: 600 })],
      20,
    );

    const goesOn = play(
      [still({ x: 160, y: 600 }), line({ x: 240, y: 600 }, { x: 240, y: 400 })],
      40,
      both.at(-1) ?? null,
    );

    expect(pinches([...both, ...goesOn])).toBe(false);
  });

  it("scroll it when one goes past one that was there before", () => {
    const stays = still({ x: 201, y: 520 });

    for (const to of [
      { x: 201, y: 200 },
      { x: 400, y: 470 },
    ]) {
      expect(pinches(playLate([stays, line({ x: 201, y: 470 }, to)], 40))).toBe(false);
    }
  });

  it("pinch it when one stays and the other comes or goes, if they came down together", () => {
    const stays: Point = { x: 201, y: 520 };
    const comes = line({ x: 201, y: 240 }, { x: 201, y: 440 });

    // The second one came at once, or a little later, while the first was all but still.
    for (const past of [0, 40, 100]) {
      const hands = play([still(stays), comes], 40, waiting({ x: 204, y: 515 }, past));

      expect(endOf(hands)).toBeGreaterThan(80 / 280);
      expect(endOf(hands)).toBeLessThan(80 / 240);
      expect(endOf(play([still(stays), (along) => comes(1 - along)], 40))).toBeGreaterThan(2);
    }

    // It came after that, or the first was on its way.
    expect(pinches(play([still(stays), comes], 40, waiting(stays, 101)))).toBe(false);
    expect(pinches(play([still(stays), comes], 40, waiting({ x: 201, y: 530 }, 40)))).toBe(false);
  });

  it("pinch it when one goes and one that was there before gives way a fifth of that", () => {
    const gives = line({ x: 201, y: 520 }, { x: 201, y: 570 });
    const goes = line({ x: 201, y: 470 }, { x: 201, y: 220 });

    expect(endOf(playLate([gives, goes], 40))).toBeGreaterThan(2);
  });

  it("begin a pinch at the size the photos have, however far they went before", () => {
    const hands = play(
      [line({ x: 60, y: 400 }, { x: 180, y: 400 }), line({ x: 340, y: 400 }, { x: 220, y: 400 })],
      30,
    );

    const first = hands.find((hand) => (hand?.pair?.apart ?? null) !== null)?.pair ?? null;

    expect(first === null ? null : scaleOf(first)).toBe(1);
    // Each had gone 4 points as it began, so they were 272 apart, and are 40 by the end.
    expect(endOf(hands)).toBeCloseTo(40 / 272);
  });

  it("pinch it in the midst of a scroll", () => {
    const one = { x: 180, y: 700 };
    const other = { x: 220, y: 700 };
    const up = { x: 0, y: -310 };

    const scroll = play(
      [line(one, { ...one, y: one.y + up.y }), line(other, { ...other, y: other.y + up.y })],
      20,
    );

    const pinch = play(
      [line({ x: 180, y: 390 }, { x: 80, y: 390 }), line({ x: 220, y: 390 }, { x: 320, y: 390 })],
      20,
      scroll.at(-1) ?? null,
    );

    expect(pinches(scroll)).toBe(false);
    expect(endOf(pinch)).toBeGreaterThan(2.5);
  });

  it("don't pinch it by a thumb that trembles, wherever and however the other goes", () => {
    fc.assert(
      fc.property(
        point,
        point,
        point,
        steps,
        fc.array(fc.record({ by: fc.integer({ min: 0, max: 44 }), angle }), { minLength: 1 }),
        (thumb, start, end, count, trembles) => {
          let at = 0;

          const rests: Path = () => {
            const { by, angle: towards } = trembles[at % trembles.length] ?? { by: 0, angle: 0 };

            at += 1;

            return from(thumb, by / 10, towards);
          };

          expect(pinches(playLate([rests, line(start, end)], count))).toBe(false);
        },
      ),
    );
  });

  it("don't pinch it by any way they go together", () => {
    fc.assert(
      fc.property(point, point, point, steps, (one, apart, by, count) => {
        const other = { x: one.x + apart.x, y: one.y + apart.y };
        const along = (start: Point): Path => line(start, { x: start.x - by.x, y: start.y + by.y });

        expect(pinches(play([along(one), along(other)], count))).toBe(false);
      }),
    );
  });

  it("don't pinch it while one of them lags behind the other", () => {
    fc.assert(
      fc.property(
        point,
        point,
        angle,
        fc.integer({ min: 60, max: 600 }),
        fc.integer({ min: 0, max: 29 }),
        steps,
        (one, other, goes, far, lag, count) => {
          const ahead: Path = (along) => from(one, along * far, goes);
          const behind: Path = (along) => from(other, Math.max(0, along * far - lag), goes);

          expect(pinches(play([ahead, behind], count))).toBe(false);
        },
      ),
    );
  });

  it("pinch it whichever way they lie, slow or fast, and while the hand goes along", () => {
    fc.assert(
      fc.property(
        point,
        angle,
        fc.integer({ min: 20, max: 200 }),
        fc.integer({ min: 20, max: 200 }),
        fc.integer({ min: 0, max: 80 }),
        angle,
        steps,
        (middle, lies, near, far, part, goes, count) => {
          if (Math.abs(far - near) < 20) return;

          // The hand goes along by less than the fingers do, or they go the same way.
          const ends = from(middle, (part / 100) * Math.abs(far - near), goes);

          const [one, other] = [0, Math.PI].map((turn) =>
            line(from(middle, near, lies + turn), from(ends, far, lies + turn)),
          );

          if (one === undefined || other === undefined) throw new Error("There are two");

          const hands = play([one, other], count);
          const pair = hands.at(-1)?.pair ?? null;

          expect(pinches(hands)).toBe(true);
          expect(endOf(hands) > 1).toBe(far > near);
          expect(pair === null ? null : middleOf(pair).x).toBeCloseTo(ends.x);
        },
      ),
    );
  });

  it("pinch it while the hand goes further than they do", () => {
    fc.assert(
      fc.property(
        point,
        angle,
        fc.integer({ min: 20, max: 200 }),
        fc.integer({ min: 30, max: 200 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 250 }),
        angle,
        steps,
        (middle, lies, near, more, isOut, part, goes, count) => {
          const [start, end] = isOut ? [near, near + more] : [near + more, near];
          const ends = from(middle, (part / 100) * more, goes);

          const hands = play(
            [
              line(from(middle, start, lies), from(ends, end, lies)),
              line(from(middle, -start, lies), from(ends, -end, lies)),
            ],
            count,
          );

          expect(endOf(hands) > 1).toBe(isOut);
          expect(endOf(hands) < 1).toBe(!isOut);
        },
      ),
    );
  });

  it("go on with a pinch until one of them leaves, whatever a third one does", () => {
    const hands = play(
      [
        line({ x: 180, y: 400 }, { x: 80, y: 400 }),
        line({ x: 220, y: 400 }, { x: 320, y: 400 }),
        line({ x: 200, y: 700 }, { x: 200, y: 100 }),
      ],
      20,
    );

    const pinching = hands.at(-1) ?? null;

    const [one, other, third] = [
      { id: 0, x: 80, y: 400 },
      { id: 1, x: 320, y: 400 },
      { id: 2, x: 200, y: 100 },
    ] as const;

    expect(endOf(hands)).toBeGreaterThan(3);
    // They hold still, which ends nothing.
    expect(handAfter(pinching, [third, other, one], 200)?.pair?.apart).toBe(pinching?.pair?.apart);
    // The one that stays begins anew with the third, and alone is no pair.
    expect(handAfter(pinching, [other, third], 200)?.pair).toMatchObject({
      apart: null,
      now: [other, third],
    });
    expect(handAfter(pinching, [other], 200)?.pair).toBeNull();
    expect(handAfter(pinching, [], 200)).toBeNull();
    expect(handAfter(null, [], 200)).toBeNull();
  });

  it("don't pinch it by a thumb that stays after one, as another finger scrolls", () => {
    const pinched = play(
      [line({ x: 380, y: 400 }, { x: 390, y: 400 }), line({ x: 220, y: 400 }, { x: 80, y: 400 })],
      20,
    );

    const thumb: Finger = { id: 0, x: 390, y: 400 };
    const alone = handAfter(pinched.at(-1) ?? null, [thumb], 170);
    const scrolls = line({ x: 390, y: 700 }, { x: 390, y: 450 });

    expect(pinches(pinched)).toBe(true);
    expect(pinches(play([still(thumb), scrolls], 40, alone))).toBe(false);
  });

  it("don't pinch it from one point, where they are on no line", () => {
    const at = { x: 200, y: 400 };

    expect(pinches(play([still(at), still(at)], 5))).toBe(false);
  });
});
