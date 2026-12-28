import type { FunctionPath } from "@lar-media/contracts/command";
import type { OptimisticUpdate } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import type { Value } from "convex/values";

type Args = Record<string, Value>;

const starsOf = makeFunctionReference<"query", Args, Value>("music/stars:get");

/**
 * What a mutation makes a query answer as soon as it is sent, by the mutation's path. The Convex
 * client shows it to everything that follows the query, in the order the mutations were sent, and
 * takes it back when the server's own answer includes the mutation or the server refuses it.
 */
export const OPTIMISTIC_UPDATES: Partial<Record<FunctionPath, OptimisticUpdate<Args>>> = {
  "music/stars:set": (answers, { trackId, stars }) => {
    if (trackId === undefined || stars === undefined) return;

    // A query still loading has no answer to go back to, so followers would keep a refused one.
    // The client runs this again on the answer when it comes, while the mutation is on its way.
    if (answers.getQuery(starsOf, { trackId }) === undefined) return;

    answers.setQuery(starsOf, { trackId }, { stars });
  },
};
