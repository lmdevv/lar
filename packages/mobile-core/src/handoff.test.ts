import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createHandoff, HELD_CARDS } from "./handoff";

interface Card {
  readonly id: string;
  readonly name: string;
}

const numbered = (index: number): Card => ({ id: `r${index}`, name: `Record ${index}` });

describe("a handoff", () => {
  it("hands a page only the card pressed for its own id", () => {
    const handoff = createHandoff<string, Card>(() => undefined);

    handoff.pressing({ id: "a", name: "A" });
    handoff.pressing({ id: "b", name: "B" });

    expect(handoff.cardFor("a")).toEqual({ id: "a", name: "A" });
    expect(handoff.cardFor("b")).toEqual({ id: "b", name: "B" });
    expect(handoff.cardFor("c")).toBeNull();
  });

  it("drops the record pressed longest ago once more than the limit are held", () => {
    const handoff = createHandoff<string, Card>(() => undefined);

    for (let index = 0; index < HELD_CARDS; index += 1) handoff.pressing(numbered(index));

    // Pressing r0 again makes it the newest, so the next record past the limit drops r1.
    handoff.pressing(numbered(0));
    handoff.pressing(numbered(HELD_CARDS));

    expect(handoff.cardFor("r1")).toBeNull();
    expect(handoff.cardFor("r0")).toEqual(numbered(0));
    expect(handoff.cardFor(`r${HELD_CARDS}`)).toEqual(numbered(HELD_CARDS));
    expect(handoff.cardFor("r2")).toEqual(numbered(2));
  });

  it("holds each record's last pressed card, for the last presses of up to its limit of records", () => {
    const ids = fc.constantFrom(
      ...Array.from({ length: HELD_CARDS + 5 }, (_, index) => `r${index}`),
    );

    const press = fc.record({ id: ids, name: fc.string() });

    fc.assert(
      fc.property(
        fc.array(press, { minLength: HELD_CARDS + 5, maxLength: 80, size: "max" }),
        (presses) => {
          const preloaded: Array<string> = [];
          const handoff = createHandoff<string, Card>((card) => preloaded.push(card.id));

          for (const pressed of presses) handoff.pressing(pressed);

          // Every press starts its own record's queries.
          expect(preloaded).toEqual(presses.map(({ id }) => id));

          // The records pressed most recently, newest first, up to the limit.
          const newestFirst: Array<string> = [];

          for (let index = presses.length - 1; index >= 0; index -= 1) {
            const id = presses[index]?.id;

            if (id !== undefined && !newestFirst.includes(id)) newestFirst.push(id);
          }

          const recent = new Set(newestFirst.slice(0, HELD_CARDS));

          for (let index = 0; index < HELD_CARDS + 5; index += 1) {
            const id = `r${index}`;
            const last = presses.findLast((pressed) => pressed.id === id);
            const held = handoff.cardFor(id);

            if (last === undefined || !recent.has(id)) expect(held).toBeNull();
            else expect(held).toEqual(last);
          }
        },
      ),
    );
  });
});
