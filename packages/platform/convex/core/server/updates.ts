import { register } from "../../../commands/core/server/updates";
import { updateCheckOf, updateChecksEnabled } from "../updateChecks/model";

export const { status, configure } = register({
  status: async (ctx) => {
    const [enabled, row] = await Promise.all([updateChecksEnabled(ctx.db), updateCheckOf(ctx.db)]);

    return {
      enabled,
      server:
        row === null
          ? null
          : {
              allowed: row.allowed,
              install: row.install,
              available: enabled && row.allowed ? row.available : null,
              checkedAt: row.checkedAt,
            },
    };
  },
  configure: async (ctx, { enabled }) => {
    const row = await ctx.db.query("updateCheckSettings").first();

    if (row === null) await ctx.db.insert("updateCheckSettings", { enabled });
    else if (row.enabled !== enabled) await ctx.db.patch(row._id, { enabled });

    return null;
  },
});
