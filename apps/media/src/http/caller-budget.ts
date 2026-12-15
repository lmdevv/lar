/**
 * The request budget a route spends before it asks the core who is calling, so a flood of made-up
 * tokens costs the core no more calls than the budget holds. A core session token is a JWT whose
 * subject names its person and session (`<user>|<session>`, as Convex Auth issues it), and a page
 * swaps in a new one every few minutes. Once the core accepts a token, the route remembers its
 * session, and every later token that names that session, the swapped-in ones included, draws on
 * the session's own budget; every other token draws on one budget they share. A token's claim is
 * read without checking its signature, so a forged one draws on, and can end, only the budget of
 * the session it names, person and session as only that session's own tokens carry them: the core
 * still checks every request, and a token it refuses makes the route forget the session it names.
 */
import { Effect, Exit, Option, Predicate, Redacted, Schema } from "effect";

import { makeLimiter } from "./rate-limit.ts";

/** Sessions remembered at most; past it, the one accepted longest ago is forgotten. */
export const MAX_REMEMBERED = 10_000;

/**
 * Sessions of one person remembered at most; past it, that person's accepted longest ago is
 * forgotten, so one person signing in again and again cannot push out anyone else's.
 */
export const MAX_REMEMBERED_PER_PERSON = 32;

interface Budget {
  readonly burst: number;
  readonly perSecond: number;
}

/** The person and session a token claims, before the core says whether it holds. */
interface Claim {
  readonly person: string;
  readonly session: string;
}

const decodePayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sub: Schema.String })),
);

/** What `bearer` claims, read without checking its signature: none for a token that is no JWT. */
const claimOf = (bearer: Redacted.Redacted): Option.Option<Claim> => {
  const payload = Redacted.value(bearer).split(".")[1];

  if (payload === undefined) return Option.none();

  return decodePayload(Buffer.from(payload, "base64url").toString("utf8")).pipe(
    Option.flatMap(({ sub }) => {
      const [person = "", session = "", ...rest] = sub.split("|");

      return person === "" || session === "" || rest.length > 0
        ? Option.none()
        : Option.some({ person, session });
    }),
  );
};

/** The first of `values`, the one put in longest ago. */
const oldest = (values: Iterable<string>): string | undefined => {
  for (const value of values) return value;

  return undefined;
};

/** A route's budget for the requests it takes before it asks the core who is calling. */
export interface CallerBudget {
  /** Spends one request of `bearer`'s budget at `now`: none, or the seconds it must wait. */
  readonly take: (bearer: Redacted.Redacted, now: number) => Option.Option<number>;
  /**
   * Runs `check`, the core's check of `bearer`, and remembers the session `bearer` names when it
   * passes; when the core refuses `bearer` (`Unauthenticated`), forgets that session, if `bearer`
   * names it as the core accepted it. A core that cannot answer changes nothing.
   */
  readonly checked: <A, E, R>(
    bearer: Redacted.Redacted,
    check: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

/** `budget` for each session the core accepted a token of, and `budget` once more for the rest. */
export const makeCallerBudget = (budget: Budget): CallerBudget => {
  const take = makeLimiter(MAX_REMEMBERED + 1);
  /** Each remembered session's person, by session, the one accepted longest ago first. */
  const remembered = new Map<string, string>();
  /** Each person's remembered sessions, the one accepted longest ago first. */
  const sessionsOf = new Map<string, Set<string>>();

  const forget = (session: string): void => {
    const person = remembered.get(session);

    if (person === undefined) return;
    remembered.delete(session);
    const theirs = sessionsOf.get(person);

    theirs?.delete(session);

    if (theirs?.size === 0) sessionsOf.delete(person);
  };

  const remember = ({ person, session }: Claim): void => {
    forget(session);
    remembered.set(session, person);
    const theirs = sessionsOf.get(person) ?? new Set<string>();

    theirs.add(session);
    sessionsOf.set(person, theirs);

    const pushedOut =
      theirs.size > MAX_REMEMBERED_PER_PERSON
        ? oldest(theirs)
        : remembered.size > MAX_REMEMBERED
          ? oldest(remembered.keys())
          : undefined;

    if (pushedOut !== undefined) forget(pushedOut);
  };

  /** Whether `claim` names a remembered session as the core accepted it, person and all. */
  const known = (claim: Option.Option<Claim>): claim is Option.Some<Claim> =>
    Option.isSome(claim) && remembered.get(claim.value.session) === claim.value.person;

  return {
    take: (bearer, now) => {
      const claim = claimOf(bearer);
      const key = known(claim) ? `session\u0000${claim.value.session}` : "unknown";

      return take([[key, budget]], now);
    },
    checked: (bearer, check) =>
      Effect.onExit(check, (exit) =>
        Effect.sync(() => {
          const claim = claimOf(bearer);

          if (Option.isSome(claim) && Exit.isSuccess(exit)) {
            remember(claim.value);

            return;
          }

          const refused = Option.exists(Exit.findErrorOption(exit), (error) =>
            Predicate.isTagged(error, "Unauthenticated"),
          );

          if (refused && known(claim)) forget(claim.value.session);
        }),
      ),
  };
};
