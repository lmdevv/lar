import { register } from "../../commands/core/guests";
import { asPerson } from "./accounts/users";
import { callerUser } from "./auth/caller";
import { changeGuestAccess, guestAccessOf, shownTarget, switchedOff } from "./guests/model";
import { guestLinkOf, newLinkStanding } from "./guests/standing";
import { fail } from "./lib/errors";
import { requireAccount, requireServer } from "./permissions/authorize";
import { can } from "./permissions/policy";
import { endUserSessions } from "./sessions";

export const { status, configure, allow, current } = register({
  status: async (ctx, _args, caller) => {
    const [access, me] = await Promise.all([guestAccessOf(ctx.db), callerUser(ctx, caller)]);

    const offer = can(caller, "offer", {
      ...newLinkStanding(access, caller, me),
      about: { kind: "standing" },
    });

    return {
      enabled: access.enabled,
      address: access.address,
      mayShare: offer.allowed,
    };
  },
  configure: async (ctx, { enabled }, caller) => {
    requireServer(caller, "configureGuests");

    await changeGuestAccess(ctx.db, (access) =>
      !enabled
        ? switchedOff(access)
        : access.address === null
          ? fail(
              "conflict",
              "This install has no guest address; set MEDIA_GUEST_URL (guestUrl on NixOS) and restart it",
            )
          : { ...access, enabled: true },
    );

    return null;
  },
  allow: async (ctx, { userId, allowed }, caller) => {
    const person = await requireAccount(ctx, caller, "allowSharing", userId);

    if (person.role !== "member") return fail("forbidden", "Only a member is allowed to share");

    if (allowed === (person.sharesWithGuests === true)) return null;

    await ctx.db.patch(person._id, { sharesWithGuests: allowed ? true : undefined });

    if (!allowed) await endUserSessions(ctx, person);

    return null;
  },
  current: async (ctx, _args, caller) => {
    const me = await callerUser(ctx, caller);

    if (me.role !== "guest") return null;

    const found = await guestLinkOf(ctx.db, me, Date.now());

    if (found === null) return fail("unauthenticated", "This share link no longer works");

    const { link } = found;
    const maker = asPerson(await ctx.db.get(link.maker));

    return {
      name: me.username,
      sharedBy: maker?.username ?? "",
      target: shownTarget(link.target),
      expiresAt: link.expiresAt,
    };
  },
});
