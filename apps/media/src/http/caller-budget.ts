/**
 * The request budget a route spends before it asks the core who is calling, so a flood of made-up
 * tokens costs the core no more calls than the budget holds. A token the core accepted in the last
 * `REMEMBERED_MS` draws on a budget of its own, so callers the core never vouched for cannot use
 * up a signed-in caller's share; every other token draws on one budget they share. It keeps a
 * token's SHA-256, never the token, and remembering only picks the budget: the core still checks
 * every request, and a token it refuses is forgotten at once.
 */
import { createHash } from "node:crypto";

import { Effect, Exit, Redacted } from "effect";
import type { Option } from "effect";

import { makeLimiter } from "./rate-limit.ts";

/**
 * How long a token the core accepted keeps a budget of its own after its last acceptance: longer
 * than a device's quiet spells between batches, and harmless past a session's end, since the core
 * refuses the token's next request and that refusal forgets it.
 */
export const REMEMBERED_MS = 10 * 60_000;

/** Tokens remembered at most; past it, the one accepted longest ago is forgotten. */
const MAX_REMEMBERED = 10_000;

interface Budget {
  readonly burst: number;
  readonly perSecond: number;
}

/** A route's budget for the requests it takes before it asks the core who is calling. */
export interface CallerBudget {
  /** Spends one request of `bearer`'s budget at `now`: none, or the seconds it must wait. */
  readonly take: (bearer: Redacted.Redacted, now: number) => Option.Option<number>;
  /**
   * Runs `check`, the core's check of `bearer` at `now`, and remembers the token when it passes:
   * the token draws on a budget of its own from then until `REMEMBERED_MS` after its last pass,
   * and on the shared one from any failure on.
   */
  readonly checked: <A, E, R>(
    bearer: Redacted.Redacted,
    now: number,
    check: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

const digest = (bearer: Redacted.Redacted): string =>
  createHash("sha256").update(Redacted.value(bearer)).digest("hex");

/** `budget` for each token the core accepted lately, and `budget` once more for all the rest. */
export const makeCallerBudget = (budget: Budget): CallerBudget => {
  const take = makeLimiter();
  /** When the core last accepted each token, by the token's SHA-256, the longest ago first. */
  const accepted = new Map<string, number>();

  return {
    take: (bearer, now) => {
      const key = digest(bearer);
      const at = accepted.get(key);
      const known = at !== undefined && now - at < REMEMBERED_MS;

      if (at !== undefined && !known) accepted.delete(key);

      return take([[known ? `accepted\u0000${key}` : "unknown", budget]], now);
    },
    checked: (bearer, now, check) =>
      Effect.onExit(check, (exit) =>
        Effect.sync(() => {
          const key = digest(bearer);

          accepted.delete(key);

          if (Exit.isFailure(exit)) return;
          accepted.set(key, now);

          const oldest = accepted.keys().next();

          if (accepted.size > MAX_REMEMBERED && oldest.done !== true) accepted.delete(oldest.value);
        }),
      ),
  };
};
