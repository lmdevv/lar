import { assert, describe, it } from "@effect/vitest";
import { Unauthenticated } from "@lar-media/contracts/errors";
import { TransportError } from "@lar-media/sdk/effect";
import { Effect, Option, Redacted } from "effect";
import type { Schema } from "effect";

import { MAX_REMEMBERED, MAX_REMEMBERED_PER_PERSON, makeCallerBudget } from "./caller-budget.ts";

const BUDGET = { burst: 2, perSecond: 1 };

const encoded = (value: Schema.Json): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** A token of `person`'s session `session`, shaped as the core's: its subject names both. */
const tokenOf = (person: string, session: string): Redacted.Redacted =>
  Redacted.make(
    [encoded({ alg: "RS256" }), encoded({ sub: `${person}|${session}` }), "signature"].join("."),
  );

/** A budget with every session of `sessions` accepted by the core in turn, then the shared budget spent. */
const budgetAfter = (sessions: ReadonlyArray<readonly [string, string]>) => {
  const callers = makeCallerBudget(BUDGET);

  for (const [person, session] of sessions) {
    Effect.runSync(callers.checked(tokenOf(person, session), Effect.void));
  }

  while (Option.isNone(callers.take(Redacted.make("made-up"), 0))) {
    // Spends the budget every token of no remembered session shares.
  }

  return callers;
};

/** Whether a new token of `person`'s session `session` still draws on a budget of its own. */
const drawsOwn = (
  callers: ReturnType<typeof makeCallerBudget>,
  person: string,
  session: string,
): boolean => Option.isNone(callers.take(tokenOf(person, session), 0));

describe("the budget a route spends before it asks the core who is calling", () => {
  it("keeps each session's budget for every token of it, and nothing else's", () => {
    const callers = budgetAfter([["ana", "a1"]]);

    assert.deepStrictEqual(
      [
        drawsOwn(callers, "ana", "a1"),
        drawsOwn(callers, "ana", "a2"),
        drawsOwn(callers, "bo", "a1"),
      ],
      [true, false, false],
    );
    assert.isTrue(Option.isSome(callers.take(Redacted.make("no.jwt"), 0)));
  });

  it("remembers at most a person's newest sessions, so one person's sign-ins push out only theirs", () => {
    const busy = Array.from(
      { length: MAX_REMEMBERED_PER_PERSON + 1 },
      (_, index) => ["busy", `b${index}`] as const,
    );

    const callers = budgetAfter([["other", "o1"], ...busy]);

    assert.deepStrictEqual(
      [
        drawsOwn(callers, "other", "o1"),
        drawsOwn(callers, "busy", "b0"),
        drawsOwn(callers, "busy", "b1"),
        drawsOwn(callers, "busy", `b${MAX_REMEMBERED_PER_PERSON}`),
      ],
      [true, false, true, true],
    );
  });

  it("forgets the session accepted longest ago past its cap, counting each acceptance anew", () => {
    const sessions = Array.from(
      { length: MAX_REMEMBERED },
      (_, index) => [`p${index}`, `s${index}`] as const,
    );

    // `s0` is accepted again, as a page's next batch would be, before one session too many.
    const callers = budgetAfter([...sessions, ["p0", "s0"], ["late", "s-late"]]);

    assert.deepStrictEqual(
      [
        drawsOwn(callers, "p0", "s0"),
        drawsOwn(callers, "p1", "s1"),
        drawsOwn(callers, "p2", "s2"),
        drawsOwn(callers, "late", "s-late"),
      ],
      [true, false, true, true],
    );
  });

  it("forgets a session only when the core refuses a token of it, not when it cannot answer", () => {
    const callers = budgetAfter([
      ["ana", "a1"],
      ["bo", "b1"],
    ]);

    const unreachable = new TransportError({
      operation: "core.auth.sessions.current",
      message: "The core could not be reached",
      cause: null,
    });

    Effect.runSync(Effect.exit(callers.checked(tokenOf("ana", "a1"), Effect.fail(unreachable))));
    Effect.runSync(
      Effect.exit(
        callers.checked(
          tokenOf("bo", "b1"),
          Effect.fail(new Unauthenticated({ message: "Ended" })),
        ),
      ),
    );

    assert.deepStrictEqual(
      [drawsOwn(callers, "ana", "a1"), drawsOwn(callers, "bo", "b1")],
      [true, false],
    );
  });
});
