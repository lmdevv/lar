import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { openQuestions } from "./questions";
import type { Ground, Question } from "./questions";

const question: Question = { title: "Sign out?", action: "Sign out" };

/** A place that asks, whose ground the test changes, and whose alerts it answers. */
const place = (first: Ground) => {
  const open: Array<(agreed: boolean) => void> = [];
  const done: Array<string> = [];
  let ground = first;

  const { stand, confirm } = openQuestions(
    () => ground,
    () => {
      const { promise, resolve } = Promise.withResolvers<boolean>();

      open.push(resolve);

      return promise;
    },
  );

  return {
    stand,
    done,
    open,
    moveTo: (next: Ground) => {
      ground = next;
    },
    ask: (name: string, before: Promise<unknown> = Promise.resolve()) =>
      confirm(async ({ agrees }) => {
        await before;

        return (await agrees(question)) ? () => done.push(name) : null;
      }),
  };
};

/** Does `act` with one after the other, each once the one before is through. */
const inTurn = <A>(all: ReadonlyArray<A>, act: (each: A) => Promise<void>): Promise<void> =>
  all.reduce((before, each) => before.then(() => act(each)), Promise.resolve());

const settled = () => new Promise(setImmediate);

describe("a question before something that can't be undone", () => {
  it("does what was agreed to, and nothing when it was not", async () => {
    const { ask, open, done } = place(["home", "ann"]);

    await inTurn([false, true], async (agreed) => {
      const asked = ask(String(agreed));

      await settled();
      open.pop()?.(agreed);
      await asked;
    });

    expect(done).toEqual(["true"]);
  });

  it.each<[string, Ground]>([
    ["someone else is signed in", ["home", "bob"]],
    ["the app is at another server", ["cabin", "ann"]],
    ["nobody is signed in", ["home", null]],
    ["its screen is gone", null],
  ])("does nothing once %s", async (_name, next) => {
    const { ask, open, done, moveTo } = place(["home", "ann"]);
    const asked = ask("signed out");

    await settled();
    moveTo(next);
    open[0]?.(true);
    await asked;
    expect(done).toEqual([]);
  });

  it("is not asked when its ground went while the app looked what is lost", async () => {
    const { ask, open, done, moveTo } = place(["home", "ann"]);
    const { promise, resolve } = Promise.withResolvers<void>();
    const asked = ask("signed out", promise);

    moveTo(["home", "bob"]);
    resolve();
    await asked;
    expect(open).toEqual([]);
    expect(done).toEqual([]);
  });

  it("needs no alert to be void: what would be done without asking isn't done either", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    let ground: Ground = ["home", "ann"];
    const done: Array<string> = [];

    const { confirm } = openQuestions(
      () => ground,
      () => Promise.resolve(true),
    );

    const asked = confirm(async () => {
      await promise;

      return () => done.push("signed out");
    });

    ground = null;
    resolve();
    await asked;
    expect(done).toEqual([]);
  });

  it("is asked once however often the button is pressed, and again after that", async () => {
    const { ask, open, done } = place(["home", "ann"]);
    const presses = [ask("first"), ask("second")];

    await settled();
    expect(open).toHaveLength(1);
    open.pop()?.(true);
    await Promise.all(presses);

    const again = ask("third");

    await settled();
    open.pop()?.(true);
    await again;
    expect(done).toEqual(["first", "third"]);
  });

  it("is asked on its own ground while an older one is still open, which then counts for nothing", async () => {
    const { ask, open, done, moveTo } = place(["home", "ann"]);
    const older = ask("older");

    await settled();
    moveTo(["home", "bob"]);

    const newer = ask("newer");

    await settled();
    expect(open).toHaveLength(2);
    open[0]?.(true);
    await older;
    expect(done).toEqual([]);

    // The newer one is open still, so a second press asks nothing.
    await ask("second press");
    expect(open).toHaveLength(2);
    open[1]?.(true);
    await newer;
    expect(done).toEqual(["newer"]);
  });

  it("is agreed to on its ground alone, also for who takes hold of it by themselves", async () => {
    const { stand, open, moveTo } = place(["home", "ann"]);
    const { agrees, isHere } = stand();
    const agreed = [agrees(question), agrees(question)];

    await settled();
    open[0]?.(true);
    expect(await agreed[0]).toBe(true);
    moveTo(null);
    open[1]?.(true);
    expect(await agreed[1]).toBe(false);
    expect(isHere()).toBe(false);
  });

  it("can be asked again after the app failed to ask", async () => {
    const { ask, open, done } = place(["home", "ann"]);

    await expect(ask("first", Promise.reject(new Error("No")))).rejects.toThrow("No");
    const asked = ask("second");

    await settled();
    open.pop()?.(true);
    await asked;
    expect(done).toEqual(["second"]);
  });

  it("is never acted on for another ground, in whatever order things happen", async () => {
    const grounds: ReadonlyArray<Ground> = [
      ["home", "ann"],
      ["home", "bob"],
      ["cabin", "ann"],
      null,
    ];

    const step = fc.oneof(
      fc.record({ kind: fc.constant("move" as const), to: fc.constantFrom(...grounds) }),
      fc.record({ kind: fc.constant("ask" as const) }),
      fc.record({
        kind: fc.constant("answer" as const),
        nth: fc.nat(3),
        agreed: fc.boolean(),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 30 }), async (steps) => {
        const { ask, open, done, moveTo } = place(grounds[0] ?? null);
        let here: Ground = grounds[0] ?? null;

        await inTurn(steps, async (each) => {
          const before = done.length;

          if (each.kind === "move") {
            here = each.to;
            moveTo(here);
          } else if (each.kind === "ask") {
            void ask(JSON.stringify(here));
          } else {
            open.splice(each.nth, 1)[0]?.(each.agreed);
          }

          await settled();

          // What was done is what was asked on the very ground that is there now.
          for (const name of done.slice(before)) {
            expect(each).toMatchObject({ kind: "answer", agreed: true });
            expect(name).toBe(JSON.stringify(here));
            expect(here).not.toBeNull();
          }
        });
      }),
      { numRuns: 300 },
    );
  });
});

it("is the only way the app asks: nothing else shows the alert by itself", () => {
  const root = join(import.meta.dirname, "..");

  const asking = readdirSync(root, { encoding: "utf8", recursive: true }).filter(
    (name) =>
      /(?<!\.test)\.tsx?$/u.test(name) &&
      /from "(?:@\/lib|\.)\/agrees"/u.test(readFileSync(join(root, name), "utf8")),
  );

  expect(asking).toEqual(["session/use-questions.ts"]);
});
