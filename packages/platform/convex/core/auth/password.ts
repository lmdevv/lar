import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { Value } from "convex/values";

import { internal } from "../../_generated/api";
import { internalMutation, internalQuery } from "../../_generated/server";
import { fail } from "../lib/errors";
import { checkTypedPassword, passwordHashOf, passwordMatches, signInLimit } from "../lib/passwords";
import { refundAttempt, takeAttempt } from "../lib/rateLimit";
import { parseUsername } from "../lib/usernames";
import { isSuspended } from "../permissions/policy";
import { openSession } from "../sessions";
import type { SignedIn } from "../sessions";
import { behindBoundary, spendPass, spentPass } from "./passes";

/**
 * Convex Auth's own password accounts are not used: its `retrieveAccount` does not limit unknown
 * usernames, and its `createAccount` signs an existing account in with no limit at all.
 */

const WRONG = "Wrong username or password";

const UNKNOWN_USERNAME_HASH =
  "9b85878bab07975235c82ca16d4a436e:0e1a61cd72f6f24ec60a72c2c52b1ec4d79462d0ddb8aace2393cf133f297751fad1d7522d5d45a61502e21540c850defcb7f1e39304ee99dd31964fa2a56c8d";

const credentials = { username: v.string(), password: v.string() };

export const parseCredentials = makeFunctionReference<
  "query",
  Partial<Record<string, Value | undefined>>,
  { readonly username: string; readonly password: string }
>("core/auth/password:parse");

/** Checks the sign-in params' shape. */
export const parse = internalQuery({
  args: credentials,
  returns: v.object(credentials),
  handler: (_ctx, args) => args,
});

/**
 * The password provider. Refuses with `invalid_args` for malformed params or an overlong password,
 * `rate_limited` once the username's bucket is empty, and one `unauthenticated` message otherwise.
 */
export const passwordProvider = behindBoundary({
  id: "password",
  authorize: async (params, ctx, pass): Promise<SignedIn> => {
    const { username, password } = await ctx.runQuery(parseCredentials, params);

    checkTypedPassword(password);

    const parsed = parseUsername(username);

    if (parsed === null) return fail("unauthenticated", WRONG);

    const attempted = await ctx.runMutation(internal.core.auth.password.attempt, {
      pass,
      usernameKey: parsed.usernameKey,
    });

    if (attempted.kind === "limited") {
      return fail("rate_limited", "Too many sign-in attempts; wait a few minutes and try again");
    }

    const matches = await passwordMatches(
      attempted.kind === "known" ? attempted.hash : UNKNOWN_USERNAME_HASH,
      password,
    );

    if (attempted.kind !== "known" || !matches) return fail("unauthenticated", WRONG);

    const opened = await ctx.runMutation(internal.core.auth.password.open, {
      userId: attempted.userId,
      hash: attempted.hash,
      usernameKey: parsed.usernameKey,
    });

    if (opened.kind === "suspended") {
      return fail("forbidden", "This account is suspended. Ask an admin to reactivate it.");
    }

    return opened.kind === "opened"
      ? { userId: opened.userId, sessionId: opened.sessionId }
      : fail("unauthenticated", WRONG);
  },
});

/** Takes a sign-in try, then finds the user and their password hash. */
export const attempt = internalMutation({
  args: {
    pass: spentPass,
    usernameKey: v.string(),
  },
  returns: v.union(
    v.object({ kind: v.literal("limited") }),
    v.object({ kind: v.literal("unknown") }),
    v.object({ kind: v.literal("known"), userId: v.id("users"), hash: v.string() }),
  ),
  handler: async (ctx, { pass, usernameKey }) => {
    await spendPass(ctx, pass, "password");

    if (!(await takeAttempt(ctx, signInLimit(usernameKey), Date.now()))) {
      return { kind: "limited" as const };
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_username_key", (q) => q.eq("usernameKey", usernameKey))
      .unique();

    const hash = user === null ? undefined : await passwordHashOf(ctx.db, user._id);

    return user === null || hash === undefined
      ? { kind: "unknown" as const }
      : { kind: "known" as const, userId: user._id, hash };
  },
});

/** Opens a password session, or reports suspension or a password/user change since `attempt`. */
export const open = internalMutation({
  args: { userId: v.id("users"), hash: v.string(), usernameKey: v.string() },
  returns: v.union(
    v.object({ kind: v.literal("changed") }),
    v.object({ kind: v.literal("suspended") }),
    v.object({ kind: v.literal("opened"), userId: v.id("users"), sessionId: v.id("authSessions") }),
  ),
  handler: async (ctx, { userId, hash, usernameKey }) => {
    const user = await ctx.db.get(userId);

    if (
      user?.kind !== "person" ||
      user.usernameKey !== usernameKey ||
      (await passwordHashOf(ctx.db, userId)) !== hash
    ) {
      return { kind: "changed" as const };
    }

    if (isSuspended(user)) return { kind: "suspended" as const };

    const now = Date.now();

    await refundAttempt(ctx, signInLimit(usernameKey), now);

    return {
      kind: "opened" as const,
      userId,
      sessionId: await openSession(ctx, user, { kind: "password" }, now),
    };
  },
});
