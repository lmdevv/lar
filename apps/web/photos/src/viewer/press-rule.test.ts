import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { pressRule } from "./press-rule";
import type { By, Place, PressEnd } from "./press-rule";

const SLIDE_MS = 220;

/** The buttons over a photo, in the places they have on the screen, and what each does. */
const BUTTONS = {
  Trash: { x: 900, y: 20, element: {} },
  Favorite: { x: 820, y: 20, element: {} },
  Older: { x: 980, y: 400, element: {} },
} as const;

type Button = keyof typeof BUTTONS;

/** How a press began, as the screen had it then. */
interface Began {
  readonly button: Button;
  /** The photo that was whole in its place and alone; null while one moved. */
  readonly photo: number | null;
  readonly at: number;
}

/** A change of a photo, and the press that made it. */
interface Made {
  readonly button: Button;
  readonly photo: number;
  readonly by: Began;
  readonly at: number;
}

/**
 * A viewer of endless photos, 0 the newest, which hands each press to the rule as the page does. It
 * keeps its own account of what was on the screen as each press began.
 */
const viewer = () => {
  const rule = pressRule();
  const made: Array<Made> = [];
  /** The presses that ended on the button and the photo they began on, and whether they counted. */
  const whole: Array<{ readonly by: Began; readonly counted: boolean }> = [];
  const down = new Map<By, Began>();
  let now = 0;
  let photo = 0;
  /** How the open photo is off its place, and when it comes to rest. */
  let moving: "held" | { readonly turns: boolean; readonly until: number } | null = null;

  const atRest = (): number | null => (moving === null ? photo : null);

  const endOf = (by: By, button: Button): PressEnd => {
    const { x, y, element } = BUTTONS[button];
    const place: Place = by === "pointer" ? { x, y } : { element };
    const rest = atRest();
    const about = button === "Older" ? "" : ` of ${rest}`;

    return { aim: rest === null ? null : `${button}${about}`, place, at: now };
  };

  const began = (button: Button): Began => ({ button, photo: atRest(), at: now });

  const click = (by: By, button: Button): void => {
    const press = down.get(by) ?? began(button);
    const counted = rule.click(by, endOf(by, button));

    if (press.button === button && press.photo !== null && press.photo === atRest()) {
      whole.push({ by: press, counted });
    }

    if (!counted) return;

    made.push({ button, photo, by: press, at: now });

    if (button !== "Favorite") photo += 1;
  };

  return {
    made,
    whole,
    wait: (ms: number): void => {
      now += ms;

      if (moving !== null && moving !== "held" && moving.until <= now) {
        if (moving.turns) photo += 1;

        moving = null;
      }
    },
    down: (by: By, button: Button): void => {
      if (by !== "pointer" && down.has(by)) return;

      down.set(by, began(button));
      rule.down(by, endOf(by, button));

      // Enter clicks as it comes down, and Space as it comes up.
      if (by === "Enter") click(by, button);
    },
    /** Another click of Enter while it is held. */
    repeat: (): void => {
      const held = down.get("Enter");

      if (held !== undefined) click("Enter", held.button);
    },
    up: (by: By, button: Button): void => {
      const held = down.get(by);

      if (held === undefined) return;

      if (by === "Space" || (by === "pointer" && held.button === button)) click(by, held.button);

      down.delete(by);

      if (by !== "pointer") rule.up(by);
    },
    /** A click alone, of no pointer and no key. */
    reader: (button: Button): void => {
      if (!down.has("Enter")) click("Enter", button);
    },
    arrow: (): void => {
      if (atRest() !== null) photo += 1;
    },
    /** A finger pulls the photo off its place, and holds it there. */
    pull: (): void => {
      moving ??= "held";
    },
    letGo: (turns: boolean): void => {
      if (moving === "held") moving = { turns, until: now + SLIDE_MS };
    },
  };
};

type Screen = ReturnType<typeof viewer>;

const button = fc.constantFrom<Button>("Trash", "Trash", "Favorite", "Older");

const by = fc.constantFrom<By>("pointer", "Enter", "Space");

/** What a person does next, or how long they wait. */
const step: fc.Arbitrary<(screen: Screen) => void> = fc.oneof(
  fc.integer({ min: 1, max: 1500 }).map((ms) => (screen: Screen) => screen.wait(ms)),
  fc.integer({ min: 1, max: 120 }).map((ms) => (screen: Screen) => screen.wait(ms)),
  fc.tuple(by, button).map(
    ([how, on]) =>
      (screen: Screen) =>
        screen.down(how, on),
  ),
  fc.tuple(by, button).map(
    ([how, on]) =>
      (screen: Screen) =>
        screen.up(how, on),
  ),
  fc.constant((screen: Screen) => screen.repeat()),
  button.map((on) => (screen: Screen) => screen.reader(on)),
  fc.constant((screen: Screen) => screen.arrow()),
  fc.constant((screen: Screen) => screen.pull()),
  fc.boolean().map((turns) => (screen: Screen) => screen.letGo(turns)),
);

describe("a press in the viewer", () => {
  it("changes the photo it began on, whatever comes in between", () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 60 }), (steps) => {
        const screen = viewer();

        for (const take of steps) take(screen);

        for (const { button: pressed, photo, by: press } of screen.made) {
          expect(press.button).toBe(pressed);
          expect(press.photo).not.toBeNull();

          if (pressed !== "Older") expect(press.photo).toBe(photo);
        }
      }),
      { numRuns: 5000 },
    );
  });

  it("counts when it ends where it began, unless another counted just before", () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 60 }), (steps) => {
        const screen = viewer();

        for (const take of steps) take(screen);

        for (const { by: press, counted } of screen.whole) {
          const isAlone = screen.made.every(({ at }) => at > press.at || press.at - at >= 500);

          if (isAlone) expect(counted).toBe(true);
        }
      }),
      { numRuns: 5000 },
    );
  });

  it.each(["pointer", "Enter", "Space"] as const)(
    "of a %s at a steady pace changes a photo each half second or so, and never two at a time",
    (how) => {
      fc.assert(
        fc.property(
          fc.integer({ min: 2, max: 1200 }),
          fc.integer({ min: 1, max: 1000 }),
          (pace, share) => {
            const screen = viewer();
            const held = Math.max(1, Math.floor((pace * share) / 1001));

            for (let count = 0; count < 40; count += 1) {
              screen.down(how, "Trash");
              screen.wait(held);
              screen.up(how, "Trash");
              screen.wait(pace - held);
            }

            const times = screen.made.map(({ by: press }) => press.at);
            const gaps = times.slice(1).map((at, index) => at - (times[index] ?? 0));

            // From where one ended to where the next began, however long either was held.
            const rests = times.slice(1).map((at, index) => at - (screen.made[index]?.at ?? 0));

            expect(Math.min(...rests, Number.POSITIVE_INFINITY)).toBeGreaterThanOrEqual(500);
            expect(Math.max(...gaps, 0)).toBeLessThanOrEqual(500 + held + pace);
            // It goes on to the end.
            expect(40 * pace - (times.at(-1) ?? 0)).toBeLessThanOrEqual(500 + held + 2 * pace);
          },
        ),
      );
    },
  );

  it("counts each time on a button that stays the same, however fast", () => {
    const screen = viewer();

    for (const on of ["Older", "Older", "Older", "Favorite", "Favorite"] as const) {
      screen.down("pointer", on);
      screen.wait(40);
      screen.up("pointer", on);
      screen.wait(60);
    }

    expect(screen.made.map(({ button: pressed, photo }) => `${pressed} ${photo}`)).toEqual([
      "Older 0",
      "Older 1",
      "Older 2",
      "Favorite 3",
      "Favorite 3",
    ]);
  });
});
