import { v } from "convex/values";

import { internalMutation } from "../../_generated/server";
import { changeGuestAccess, requireGuestAddress, switchedOff } from "./model";

/**
 * Stores the install's guest address, `MEDIA_GUEST_URL`, or null when the install has none. The
 * image's init and the NixOS module's setup run it at every start with the admin key, so the
 * address follows the install's setting and no admin edits it. Clearing it turns guest links off,
 * which ends every link made so far; storing the address already stored changes nothing.
 */
export const setAddress = internalMutation({
  args: { address: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { address }) => {
    const stored = address === null ? null : requireGuestAddress(address);

    await changeGuestAccess(ctx.db, (access) =>
      stored === null ? { ...switchedOff(access), address: null } : { ...access, address: stored },
    );

    return null;
  },
});
