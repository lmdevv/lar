import { v } from "convex/values";

import { register } from "../../../commands/core/accounts/invites";
import { assignableRole, roleScopes } from "../../../commands/scopes";
import type { CredentialScope } from "../../../commands/scopes";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { internalMutation } from "../../_generated/server";
import type { DatabaseReader } from "../../_generated/server";
import { callerUser, refuseKeys, requireCaller } from "../auth/caller";
import type { Caller } from "../auth/caller";
import { fail } from "../lib/errors";
import { paginate } from "../lib/paginate";
import { formatSecret, randomSecret, rowForSecret, sha256Hex } from "../lib/secrets";
import { requireAccount, requireServer } from "../permissions/authorize";
import { SERVER, accountTarget, can, isSuspended, principalOf } from "../permissions/policy";
import type { PersonDoc } from "../permissions/policy";
import { openSession, signedIn } from "../sessions";
import { DEFAULT_ROLE, asPerson, insertUser } from "./users";
import { spendPass, spentPass } from "../auth/passes";

const PREFIX = "mi";

const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_DAYS = 7;

const DAYS_MAX = 30;

const SIGN_IN_MS = 15 * 60 * 1000;

const DEAD = "This invite no longer works; ask for a new one";

type InviteRow = Doc<"invites">;

/** A row that makes a new user with `role`. */
type JoinRow = Extract<InviteRow, { readonly role: unknown }>;

/** A row that signs `userId` in. */
type SignInRow = Extract<InviteRow, { readonly userId: unknown }>;

/** An invite that still works, by kind, with the people it names read on this call. */
type OpenInvite =
  | { readonly kind: "join"; readonly invite: JoinRow; readonly invitedBy: PersonDoc }
  | {
      readonly kind: "signIn";
      readonly invite: SignInRow;
      readonly invitedBy: PersonDoc;
      readonly user: PersonDoc;
    };

type PersonOf = (userId: Id<"users">) => Promise<PersonDoc | null>;

const personReader =
  (db: DatabaseReader): PersonOf =>
  async (userId) =>
    asPerson(await db.get(userId));

/**
 * `invite` by kind while the people it names still back it, or null; its expiry is the caller's to
 * check. Every invite needs its maker's sessions unbroken since they made it. A join invite needs
 * its maker to still be able to invite. A sign-in invite also needs its person's sessions
 * unbroken, and a maker other than the person to still be able to reset the person's password.
 * The rows carry no tag: a join row holds `role`, a sign-in row `userId`.
 */
const openInvite = async (personOf: PersonOf, invite: InviteRow): Promise<OpenInvite | null> => {
  const invitedBy = await personOf(invite.invitedBy);

  if (
    invitedBy === null ||
    isSuspended(invitedBy) ||
    invitedBy.sessionGeneration !== invite.inviterSessionGeneration
  ) {
    return null;
  }

  if (!("userId" in invite)) {
    return can(principalOf(invitedBy), "invite", SERVER).allowed
      ? { kind: "join", invite, invitedBy }
      : null;
  }

  const user = await personOf(invite.userId);

  return user !== null &&
    !isSuspended(user) &&
    user.sessionGeneration === invite.userSessionGeneration &&
    (user._id === invitedBy._id ||
      can(principalOf(invitedBy), "resetPassword", accountTarget(user)).allowed)
    ? { kind: "signIn", invite, invitedBy, user }
    : null;
};

const openInviteFor = async (
  db: DatabaseReader,
  code: string,
  now: number,
): Promise<OpenInvite> => {
  const invite = await rowForSecret(PREFIX, code, async (rowId) => {
    const id = db.normalizeId("invites", rowId);

    return id === null ? null : db.get(id);
  });

  const open =
    invite === null || invite.expiresAt <= now ? null : await openInvite(personReader(db), invite);

  return open ?? fail("expired", DEAD);
};

/** What an open invite offers, as its lookup and the list show it. */
const offer = (open: OpenInvite) =>
  open.kind === "join"
    ? {
        kind: "join" as const,
        role: open.invite.role,
        invitedBy: open.invitedBy.username,
        expiresAt: open.invite.expiresAt,
      }
    : {
        kind: "signIn" as const,
        username: open.user.username,
        invitedBy: open.invitedBy.username,
        expiresAt: open.invite.expiresAt,
      };

/**
 * The caller's own person, when their session holds every scope their role allows, as a password
 * or device grant session does. A session that holds fewer, such as a device sign-in approved with
 * some scopes, cannot make a sign-in invite that opens a session holding all of them.
 */
const selfWithEveryScope = (caller: Caller, self: PersonDoc): PersonDoc => {
  const allowed: ReadonlyArray<CredentialScope> = roleScopes[caller.role];

  return allowed.every((scope) => caller.scopes.includes(scope))
    ? self
    : fail(
        "forbidden",
        "A sign-in invite for yourself needs a session with all your scopes; sign in with your password",
      );
};

export const insert = internalMutation({
  args: { secretHash: v.string(), role: assignableRole, expiresInDays: v.number() },
  returns: v.object({ inviteId: v.id("invites"), expiresAt: v.number() }),
  handler: async (ctx, { secretHash, role, expiresInDays }) => {
    const caller = refuseKeys(await requireCaller(ctx, "admin"));
    const inviter = await callerUser(ctx, caller);

    requireServer(caller, "invite");

    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > DAYS_MAX) {
      return fail("invalid_args", `Invites last 1 to ${DAYS_MAX} days`);
    }

    const expiresAt = Date.now() + expiresInDays * DAY_MS;

    const inviteId = await ctx.db.insert("invites", {
      secretHash,
      role,
      invitedBy: caller.userId,
      inviterSessionGeneration: inviter.sessionGeneration,
      expiresAt,
    });

    return { inviteId, expiresAt };
  },
});

/**
 * Stores a sign-in invite for `userId`: the caller themselves, from a session holding all their
 * scopes, or someone whose password the caller may reset.
 */
export const insertSignIn = internalMutation({
  args: { secretHash: v.string(), userId: v.id("users") },
  returns: v.object({ inviteId: v.id("invites"), expiresAt: v.number() }),
  handler: async (ctx, { secretHash, userId }) => {
    const caller = refuseKeys(await requireCaller(ctx, "account"));
    const maker = await callerUser(ctx, caller);

    const user =
      userId === caller.userId
        ? selfWithEveryScope(caller, maker)
        : await requireAccount(ctx, caller, "resetPassword", userId);

    const expiresAt = Date.now() + SIGN_IN_MS;

    const inviteId = await ctx.db.insert("invites", {
      secretHash,
      userId: user._id,
      userSessionGeneration: user.sessionGeneration,
      invitedBy: maker._id,
      inviterSessionGeneration: maker.sessionGeneration,
      expiresAt,
    });

    return { inviteId, expiresAt };
  },
});

export const accept = internalMutation({
  args: {
    pass: spentPass,
    code: v.string(),
    username: v.string(),
    hash: v.string(),
  },
  returns: signedIn,
  handler: async (ctx, { pass, code, username, hash }) => {
    await spendPass(ctx, pass, "invite");

    const now = Date.now();
    const found = await openInviteFor(ctx.db, code, now);

    if (found.kind !== "join") {
      return fail("invalid_args", "This invite signs someone in; send only its code");
    }

    const user = await insertUser(ctx, { username, hash, role: found.invite.role });

    await ctx.db.delete(found.invite._id);

    return { userId: user._id, sessionId: await openSession(ctx, user, { kind: "password" }, now) };
  },
});

/** Signs the person a sign-in invite names in, as their password would, and uses the invite up. */
export const redeem = internalMutation({
  args: { pass: spentPass, code: v.string() },
  returns: signedIn,
  handler: async (ctx, { pass, code }) => {
    await spendPass(ctx, pass, "invite");

    const now = Date.now();
    const found = await openInviteFor(ctx.db, code, now);

    if (found.kind !== "signIn") {
      return fail("invalid_args", "This invite makes a new account; pick a username and password");
    }

    await ctx.db.delete(found.invite._id);

    return {
      userId: found.user._id,
      sessionId: await openSession(ctx, found.user, { kind: "password" }, now),
    };
  },
});

export const { create, createSignIn, lookup, list, revoke } = register({
  create: async (ctx, { role, expiresInDays }) => {
    const secret = randomSecret(32);

    const { inviteId, expiresAt } = await ctx.runMutation(internal.core.accounts.invites.insert, {
      secretHash: await sha256Hex(secret),
      role: role ?? DEFAULT_ROLE,
      expiresInDays: expiresInDays ?? DEFAULT_DAYS,
    });

    return { inviteId, code: formatSecret(PREFIX, inviteId, secret), expiresAt };
  },
  createSignIn: async (ctx, { userId }) => {
    const secret = randomSecret(32);

    const { inviteId, expiresAt } = await ctx.runMutation(
      internal.core.accounts.invites.insertSignIn,
      { secretHash: await sha256Hex(secret), userId },
    );

    return { inviteId, code: formatSecret(PREFIX, inviteId, secret), expiresAt };
  },
  lookup: async (ctx, { code }) => offer(await openInviteFor(ctx.db, code, Date.now())),
  list: async (ctx, { paginationOpts }) => {
    const page = await paginate(
      ctx.db,
      { table: "invites", index: "by_expiration", order: "desc" },
      paginationOpts,
    );

    const read = personReader(ctx.db);
    const people = new Map<Id<"users">, Promise<PersonDoc | null>>();

    const personOf: PersonOf = (userId) => {
      const person = people.get(userId) ?? read(userId);

      people.set(userId, person);

      return person;
    };

    const open = await Promise.all(page.page.map(async (invite) => openInvite(personOf, invite)));

    return {
      ...page,
      page: open.flatMap((found) =>
        found === null ? [] : [{ inviteId: found.invite._id, ...offer(found) }],
      ),
    };
  },
  revoke: async (ctx, { inviteId }) => {
    if ((await ctx.db.get(inviteId)) === null) return fail("not_found", "No such invite");

    await ctx.db.delete(inviteId);

    return null;
  },
});
