import { v } from "convex/values";

import { internalMutation } from "../../_generated/server";
import { serverQuery } from "../lib/serverFacing";
import {
  agentsFromInternet,
  agentsSwitchedOff,
  changeGuestAccess,
  guestAccessOf,
  requireGuestAddress,
  switchedOff,
} from "./model";

/**
 * Stores the install's guest address, `LAR_GUEST_URL`, or null when the install has none. The
 * image's init and the NixOS module's setup run it at every start with the admin key, so the
 * address follows the install's setting and no admin edits it. Clearing it turns guest links off,
 * which ends every link made so far, and turns agents from the internet off, which ends every key's
 * switch; storing the address already stored changes nothing.
 */
export const setAddress = internalMutation({
  args: { address: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { address }) => {
    const stored = address === null ? null : requireGuestAddress(address);

    await changeGuestAccess(ctx.db, (access) =>
      stored === null
        ? { ...agentsSwitchedOff(switchedOff(access)), address: null }
        : { ...access, address: stored },
    );

    return null;
  },
});

/**
 * Whether the guest address serves `/mcp` now (`agentsFromInternet`). The media service watches it
 * to answer `/mcp` at the guest door as missing while it is off, before it reads a key.
 */
export const agents = serverQuery({
  args: {},
  returns: v.object({ internet: v.boolean() }),
  handler: async (ctx) => ({ internet: agentsFromInternet(await guestAccessOf(ctx.db)) }),
});
