import { register } from "../../../commands/core/accounts/photoStorage";
import { roomOf } from "../../photos/room";
import { fail } from "../lib/errors";
import { requireAccount } from "../permissions/authorize";

/**
 * How much room a person's photo vault takes, and the limit on it (ADR 0032). It answers alike for
 * someone without a vault and for one whose vault is empty.
 */
export const { get, setLimit } = register({
  get: async (ctx, { userId }, caller) =>
    roomOf(ctx.db, await requireAccount(ctx, caller, "limitPhotos", userId)),
  setLimit: async (ctx, { userId, bytes }, caller) => {
    const person = await requireAccount(ctx, caller, "limitPhotos", userId);

    if (bytes !== null && (!Number.isSafeInteger(bytes) || bytes < 0)) {
      return fail("invalid_args", "A limit is a whole number of bytes, or null for none");
    }

    await ctx.db.patch(person._id, { photoLimitBytes: bytes ?? undefined });

    return null;
  },
});
