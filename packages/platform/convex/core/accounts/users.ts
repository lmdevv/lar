import { v } from "convex/values";

import { register } from "../../../commands/core/accounts/users";
import { assignableRole } from "../../../commands/scopes";
import type { AssignableRole, Role } from "../../../commands/scopes";
import { internal } from "../../_generated/api";
import { internalMutation } from "../../_generated/server";
import type { DatabaseReader, MutationCtx } from "../../_generated/server";
import { refuseKeys, requireCaller } from "../auth/caller";
import { GUEST_KEYS_FROM } from "../guests/model";
import { fail } from "../lib/errors";
import { requireDisplayName } from "../lib/names";
import { paginate } from "../lib/paginate";
import { hashNewPassword, signInLimit, storePassword } from "../lib/passwords";
import { clearAttempts } from "../lib/rateLimit";
import { requireUsername } from "../lib/usernames";
import { requireAccount } from "../permissions/authorize";
import {
  accountStatusOf,
  asPerson,
  endsCredentials,
  isSuspended,
  suspendedAtOf,
} from "../permissions/policy";
import type { PersonDoc } from "../permissions/policy";
import { endUserCredentials, openSession, signedIn } from "../sessions";
import { spendPass, spentPass } from "../auth/passes";
import { beginAccountDeletion, evictLivePresence } from "./deletion";
import { countTrashAnew } from "../../photos/write";

export const DEFAULT_ROLE: AssignableRole = "member";

type HouseholdRole = Exclude<Role, "guest">;

const changeRole = async (
  ctx: Pick<MutationCtx, "db">,
  person: PersonDoc,
  role: HouseholdRole,
): Promise<void> => {
  if (person.role === "member" && person.sharesWithGuests === true && role !== "member") {
    await ctx.db.patch(person._id, { sharesWithGuests: undefined });
  }

  await ctx.db.patch(person._id, { role });
};

export { asPerson };

export const ownerOf = async (db: DatabaseReader): Promise<PersonDoc | null> =>
  asPerson(
    await db
      .query("users")
      .withIndex("by_role", (q) => q.eq("role", "owner"))
      .unique(),
  );

const refuseTakenKey = async (db: DatabaseReader, usernameKey: string): Promise<void> => {
  const taken = await db
    .query("users")
    .withIndex("by_username_key", (q) => q.eq("usernameKey", usernameKey))
    .first();

  if (taken !== null) fail("conflict", "That username is taken");
};

export const insertUser = async (
  ctx: Pick<MutationCtx, "db">,
  user: { readonly username: string; readonly hash: string; readonly role: HouseholdRole },
): Promise<PersonDoc> => {
  const parsed = requireUsername(user.username);
  const hasOwner = (await ownerOf(ctx.db)) !== null;

  if (user.role === "owner" && hasOwner) {
    return fail("conflict", "This server already has an owner; sign in instead");
  }

  if (user.role !== "owner" && !hasOwner) {
    return fail("forbidden", "Set up the server's owner first");
  }

  await refuseTakenKey(ctx.db, parsed.usernameKey);

  const userId = await ctx.db.insert("users", {
    kind: "person",
    ...parsed,
    role: user.role,
    sessionGeneration: 0,
    keyGeneration: 0,
  });

  await storePassword(ctx.db, userId, user.hash);

  return asPerson(await ctx.db.get(userId)) ?? fail("not_found", "The new user vanished");
};

export const renameUser = async (
  ctx: Pick<MutationCtx, "db">,
  user: PersonDoc,
  typed: string,
): Promise<void> => {
  const parsed = requireUsername(typed);

  if (parsed.usernameKey !== user.usernameKey) await refuseTakenKey(ctx.db, parsed.usernameKey);

  await ctx.db.patch(user._id, parsed);
};

/** Sets the name a person goes by, or clears it with null so they go by their username. */
export const changeDisplayName = async (
  ctx: Pick<MutationCtx, "db">,
  user: PersonDoc,
  typed: string | null,
): Promise<void> => {
  const displayName = typed === null ? undefined : requireDisplayName(typed);

  if (displayName !== user.displayName) await ctx.db.patch(user._id, { displayName });
};

export const setUp = internalMutation({
  args: {
    pass: spentPass,
    username: v.string(),
    hash: v.string(),
  },
  returns: signedIn,
  handler: async (ctx, { pass, username, hash }) => {
    await spendPass(ctx, pass, "setup");

    const user = await insertUser(ctx, { username, hash, role: "owner" });

    return {
      userId: user._id,
      sessionId: await openSession(ctx, user, { kind: "password" }, Date.now()),
    };
  },
});

export const insert = internalMutation({
  args: { username: v.string(), hash: v.string(), role: assignableRole },
  returns: v.id("users"),
  handler: async (ctx, { username, hash, role }) => {
    refuseKeys(await requireCaller(ctx, "admin"));

    return (await insertUser(ctx, { username, hash, role }))._id;
  },
});

export const {
  create,
  list,
  setRole,
  handOverOwnership,
  suspend,
  reactivate,
  remove,
  deletionStatus,
} = register({
  create: async (ctx, { username, password, role }) => {
    requireUsername(username);

    const userId = await ctx.runMutation(internal.core.accounts.users.insert, {
      username,
      hash: await hashNewPassword(password),
      role: role ?? DEFAULT_ROLE,
    });

    return { userId };
  },
  list: async (ctx, { paginationOpts }) => {
    const page = await paginate(
      ctx.db,
      {
        table: "users",
        index: "by_kind_username_key",
        range: (q) => q.eq("kind", "person").lt("usernameKey", GUEST_KEYS_FROM),
      },
      paginationOpts,
    );

    return {
      ...page,
      page: page.page.flatMap((user) =>
        user.kind === "person"
          ? [
              {
                userId: user._id,
                username: user.username,
                displayName: user.displayName ?? null,
                role: user.role,
                status: accountStatusOf(user),
                suspendedAt: suspendedAtOf(user),
              },
            ]
          : [],
      ),
    };
  },
  setRole: async (ctx, { userId, role }, caller) => {
    const target = await requireAccount(
      ctx,
      caller,
      role === "admin" ? "promote" : "demote",
      userId,
    );

    if (target.role === role) return null;

    await changeRole(ctx, target, role);

    if (endsCredentials(target.role, role)) await endUserCredentials(ctx, target);

    return null;
  },
  handOverOwnership: async (ctx, { userId }, caller) => {
    const target = await requireAccount(ctx, caller, "handOverOwnership", userId);

    await changeRole(ctx, target, "owner");
    await ctx.db.patch(caller.userId, { role: "admin" });

    return null;
  },
  suspend: async (ctx, { userId }, caller) => {
    const target = await requireAccount(ctx, caller, "suspend", userId);

    if (isSuspended(target)) return null;

    await ctx.db.patch(target._id, { suspendedAt: Date.now() });
    await endUserCredentials(ctx, target);
    await evictLivePresence(ctx, target._id, target.sessionGeneration + 1);

    return null;
  },
  reactivate: async (ctx, { userId }, caller) => {
    const target = await requireAccount(ctx, caller, "reactivate", userId);

    if (!isSuspended(target)) return null;

    await ctx.db.patch(target._id, { suspendedAt: undefined });
    await clearAttempts(ctx, signInLimit(target.usernameKey));
    await countTrashAnew(ctx, target._id);

    return null;
  },
  remove: async (ctx, { userId, confirmUsername }, caller) => {
    const target = await requireAccount(ctx, caller, "deleteAccount", userId);

    if (confirmUsername !== target.username) {
      return fail("invalid_args", "Type the exact username to confirm deleting this account");
    }

    const deletionId = await beginAccountDeletion(ctx, target);

    return { deletionId, userId: target._id };
  },
  deletionStatus: async (ctx, { deletionId }) => {
    const run =
      (await ctx.db.get(deletionId)) ?? fail("not_found", "No such account deletion record");

    return {
      deletionId: run._id,
      userId: run.userId,
      stage: run.stage,
      cleaned: run.cleaned,
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      completedAt: run.completedAt ?? null,
    };
  },
});
