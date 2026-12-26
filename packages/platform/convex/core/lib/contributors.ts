import type { Id } from "../../_generated/dataModel";
import type { DatabaseReader } from "../../_generated/server";

/** Someone named on shared things, such as a playlist's or an album's owner. */
export interface Contributor {
  readonly id: Id<"users">;
  readonly name: string;
}

/**
 * Names people for one call, reading each once: their display name, or their username. Null for
 * someone whose account is gone.
 */
export const contributors = (
  db: DatabaseReader,
): ((userId: Id<"users">) => Promise<Contributor | null>) => {
  const known = new Map<Id<"users">, Promise<Contributor | null>>();

  return async (userId) => {
    const cached = known.get(userId);

    if (cached !== undefined) return cached;

    const found = db
      .get(userId)
      .then((user) =>
        user?.kind === "person" ? { id: user._id, name: user.displayName ?? user.username } : null,
      );

    known.set(userId, found);

    return found;
  };
};
