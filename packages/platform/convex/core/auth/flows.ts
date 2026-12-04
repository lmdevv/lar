import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { Infer, Value } from "convex/values";

import { api, internal } from "../../_generated/api";
import { internalQuery } from "../../_generated/server";
import { fail } from "../lib/errors";
import { hashNewPassword } from "../lib/passwords";
import { requireUsername } from "../lib/usernames";
import type { SignedIn } from "../sessions";
import { parseCredentials } from "./password";
import { behindBoundary } from "./passes";

type Params = Partial<Record<string, Value | undefined>>;

const inviteParams = {
  code: v.string(),
  username: v.optional(v.string()),
  password: v.optional(v.string()),
};

/** A join invite's code with the new account's username and password, or a sign-in invite's code. */
const parsedInvite = v.union(
  v.object({
    kind: v.literal("join"),
    code: v.string(),
    username: v.string(),
    password: v.string(),
  }),
  v.object({ kind: v.literal("signIn"), code: v.string() }),
);

const resetParams = { code: v.string(), password: v.string() };

const guestParams = { code: v.string(), name: v.string() };

/** Checks the `invite` provider's params' shape: a code alone, or with a username and password. */
export const parseInvite = internalQuery({
  args: inviteParams,
  returns: parsedInvite,
  handler: (_ctx, { code, username, password }): Infer<typeof parsedInvite> => {
    if (username === undefined && password === undefined) return { kind: "signIn", code };

    return username !== undefined && password !== undefined
      ? { kind: "join", code, username, password }
      : fail("invalid_args", "Send an invite's code alone, or with a username and password");
  },
});

export const parseReset = internalQuery({
  args: resetParams,
  returns: v.object(resetParams),
  handler: (_ctx, args) => args,
});

/** Checks the `guest` provider's params' shape. */
export const parseGuest = internalQuery({
  args: guestParams,
  returns: v.object(guestParams),
  handler: (_ctx, args) => args,
});

const parseInviteParams = makeFunctionReference<"query", Params, Infer<typeof parsedInvite>>(
  "core/auth/flows:parseInvite",
);

const parseResetParams = makeFunctionReference<
  "query",
  Params,
  { readonly code: string; readonly password: string }
>("core/auth/flows:parseReset");

const parseGuestParams = makeFunctionReference<
  "query",
  Params,
  { readonly code: string; readonly name: string }
>("core/auth/flows:parseGuest");

export const setupProvider = behindBoundary({
  id: "setup",
  authorize: async (params, ctx, pass): Promise<SignedIn> => {
    const { username, password } = await ctx.runQuery(parseCredentials, params);

    requireUsername(username);

    if ((await ctx.runQuery(api.core.server.info, {})).hasOwner) {
      return fail("conflict", "This server already has an owner; sign in instead");
    }

    return ctx.runMutation(internal.core.accounts.users.setUp, {
      pass,
      username,
      hash: await hashNewPassword(password),
    });
  },
});

/**
 * Joins with a join invite's code and the username and password the new person picked, or signs
 * in with a sign-in invite's code alone. Params of the other kind's shape fail `invalid_args`.
 */
export const inviteProvider = behindBoundary({
  id: "invite",
  authorize: async (params, ctx, pass): Promise<SignedIn> => {
    const parsed = await ctx.runQuery(parseInviteParams, params);

    if (parsed.kind === "signIn") {
      return ctx.runMutation(internal.core.accounts.invites.redeem, { pass, code: parsed.code });
    }

    const { code, username, password } = parsed;

    requireUsername(username);
    await ctx.runQuery(api.core.accounts.invites.lookup, { code });

    return ctx.runMutation(internal.core.accounts.invites.accept, {
      pass,
      code,
      username,
      hash: await hashNewPassword(password),
    });
  },
});

export const resetProvider = behindBoundary({
  id: "reset",
  authorize: async (params, ctx, pass): Promise<SignedIn> => {
    const { code, password } = await ctx.runQuery(parseResetParams, params);

    await ctx.runQuery(api.core.accounts.resetLinks.lookup, { code });

    return ctx.runMutation(internal.core.accounts.resetLinks.redeem, {
      pass,
      code,
      hash: await hashNewPassword(password),
    });
  },
});

/**
 * A guest opening a share link under the name they give (ADR 0007). Each open lets a new guest in;
 * the core opens the session, which ends no later than the link.
 */
export const guestProvider = behindBoundary({
  id: "guest",
  authorize: async (params, ctx, pass): Promise<SignedIn> => {
    const { code, name } = await ctx.runQuery(parseGuestParams, params);

    return ctx.runMutation(internal.core.guests.links.open, { pass, code, name });
  },
});
