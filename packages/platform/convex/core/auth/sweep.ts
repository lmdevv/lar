import { v } from "convex/values";

import { internal } from "../../_generated/api";
import { internalMutation } from "../../_generated/server";
import { recoverAndSweepDeletions } from "../accounts/deletion";
import { sweepExpiredSessions } from "../sessions";

const SWEEP_BATCH = 500;

const HOUR_MS = 60 * 60 * 1000;

export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();

    const [refreshTokens, deviceCodes, oauthRequests, rateLimits, invites, resetLinks, approvals] =
      await Promise.all([
        ctx.db
          .query("authRefreshTokens")
          .withIndex("by_expiration", (q) => q.lt("expirationTime", now))
          .take(SWEEP_BATCH),
        ctx.db
          .query("deviceCodes")
          .withIndex("by_expiration", (q) => q.lt("expiresAt", now - HOUR_MS))
          .take(SWEEP_BATCH),
        ctx.db
          .query("oauthAuthRequests")
          .withIndex("by_expiration", (q) => q.lt("expiresAt", now - HOUR_MS))
          .take(SWEEP_BATCH),
        ctx.db
          .query("rateLimits")
          .withIndex("by_last_attempt", (q) => q.lt("lastAttemptTime", now - HOUR_MS))
          .take(SWEEP_BATCH),
        ctx.db
          .query("invites")
          .withIndex("by_expiration", (q) => q.lte("expiresAt", now))
          .take(SWEEP_BATCH),
        ctx.db
          .query("resetLinks")
          .withIndex("by_expiration", (q) => q.lte("expiresAt", now))
          .take(SWEEP_BATCH),
        ctx.db
          .query("tileApprovals")
          .withIndex("by_expiration", (q) => q.lte("expiresAt", now))
          .take(SWEEP_BATCH),
      ]);

    const batches = [
      refreshTokens,
      deviceCodes,
      oauthRequests,
      rateLimits,
      invites,
      resetLinks,
      approvals,
    ];

    const swept = batches.flat();

    await Promise.all(swept.map((row) => ctx.db.delete(row._id)));

    const [sessions, moreDeletions] = await Promise.all([
      sweepExpiredSessions(ctx, now, SWEEP_BATCH),
      recoverAndSweepDeletions(ctx, now),
    ]);

    if (
      sessions === SWEEP_BATCH ||
      moreDeletions ||
      batches.some((rows) => rows.length === SWEEP_BATCH)
    ) {
      await ctx.scheduler.runAfter(0, internal.core.auth.sweep.sweep, {});
    }

    return null;
  },
});
