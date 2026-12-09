import { register } from "../../../commands/core/server/agents";
import {
  agentsFromInternet,
  agentsSwitchedOff,
  changeGuestAccess,
  guestAccessOf,
} from "../guests/model";
import { fail } from "../lib/errors";

/**
 * The admin's setting for agents from the internet (ADR 0030): while it is on and the install has
 * a guest address, the guest address serves `/mcp` to API keys whose own switch is on. Turning it
 * off ends every key's switch, as turning guest links off ends every link, so turning it on again
 * serves no key until its owner switches it on again. The media service watches it to answer 404
 * at the guest door while it is off; the core checks it when it redeems a key there (`apiKeys.ts`)
 * and on every request a key's session makes there (`core.auth.sessions.current`).
 */
export const { status, configure } = register({
  status: async (ctx) => {
    const access = await guestAccessOf(ctx.db);

    return { internet: agentsFromInternet(access), address: access.address };
  },
  configure: async (ctx, { internet }) => {
    await changeGuestAccess(ctx.db, (access) =>
      !internet
        ? agentsSwitchedOff(access)
        : access.address === null
          ? fail(
              "conflict",
              "This install has no guest address; set LAR_GUEST_URL (guestUrl on NixOS) and restart it",
            )
          : { ...access, agents: true },
    );

    return null;
  },
});
