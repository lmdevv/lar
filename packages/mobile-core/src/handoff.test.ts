import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createHandoff, HELD_CARDS } from "./handoff";

interface Card {
  readonly id: string;
  readonly name: string;
}

describe("a handoff", () => {
  it("holds each record's last pressed card, for the last presses of up to its limit of records", async () => {
    const ids = fc.constantFrom(
      ...Array.from({ length: HELD_CARDS + 5 }, (_, index) => `r${index}`),
    );

    const press = fc.record({ id: ids, name: fc.string() });

    await fc.assert(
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
