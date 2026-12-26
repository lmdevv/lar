import { v } from "convex/values";

import { internalMutation } from "../_generated/server";
import { serverMutation, serverQuery } from "../core/lib/serverFacing";
import { nullable } from "../movies/validators";
import { diskIdOf, forgetDisk, keepDisk } from "./write";

/**
 * Which folder the server keeps photos in (ADR 0032). The server marks its `PHOTOS_DIR` when it
 * first uses it, and works on photos only in a folder with the mark kept here. An empty mount point
 * reads as a folder whose originals are all lost, so without the mark it would be filled anew.
 */

/** The mark of the server's photos folder; null before it first used one. */
export const current = serverQuery({
  args: {},
  returns: nullable(v.string()),
  handler: (ctx) => diskIdOf(ctx.db),
});

/** Keeps the mark the server found or wrote, unless another is kept, and answers the kept one. */
export const keep = serverMutation({
  args: { diskId: v.string() },
  returns: v.string(),
  handler: (ctx, { diskId }) => keepDisk(ctx.db, diskId),
});

/**
 * Takes the photos folder the server uses next for its own, whatever is in it. An owner runs it on
 * the host after changing the folder for one without the mark (`docs/operations.md`).
 */
export const startNew = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await forgetDisk(ctx.db);

    return null;
  },
});
