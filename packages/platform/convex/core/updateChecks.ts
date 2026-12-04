import { v } from "convex/values";

import { fail } from "./lib/errors";
import { serverMutation, serverQuery } from "./lib/serverFacing";
import { updateCheckDocument, updateCheckOf, updateChecksEnabled } from "./updateChecks/model";

const TEXT_CHARS_MAX = 64;

const isText = (text: string): boolean => text.length > 0 && text.length <= TEXT_CHARS_MAX;

const isTime = (value: number): boolean => Number.isFinite(value) && value >= 0;

/** The admins' switch and the media server's row, which the server watches to schedule its check. */
export const state = serverQuery({
  args: {},
  returns: v.object({ enabled: v.boolean(), row: v.union(v.null(), updateCheckDocument) }),
  handler: async (ctx) => {
    const [enabled, row] = await Promise.all([updateChecksEnabled(ctx.db), updateCheckOf(ctx.db)]);

    return { enabled, row };
  },
});

/**
 * Replaces the media server's row with what it learned. Refuses with `invalid_args` a release or
 * an available release that is empty or past 64 characters, or a time that is not a time.
 */
export const record = serverMutation({
  args: updateCheckDocument.fields,
  returns: v.null(),
  handler: async (ctx, recorded) => {
    if (!isText(recorded.release) || (recorded.available !== null && !isText(recorded.available))) {
      fail("invalid_args", `A release has 1 to ${TEXT_CHARS_MAX} characters`);
    }

    if (!isTime(recorded.nextAt) || (recorded.checkedAt !== null && !isTime(recorded.checkedAt))) {
      fail("invalid_args", "A time is a time since the epoch in milliseconds");
    }

    const row = await ctx.db.query("updateChecks").first();

    if (row === null) await ctx.db.insert("updateChecks", recorded);
    else await ctx.db.replace(row._id, recorded);

    return null;
  },
});
