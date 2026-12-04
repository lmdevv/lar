import { v } from "convex/values";
import type { Infer } from "convex/values";

import type { DatabaseReader } from "../../_generated/server";

/** The admins' switch for the update check. */
export const updateCheckSettingsDocument = v.object({ enabled: v.boolean() });

/** How Lar was installed, as the media server read it from `LAR_INSTALL`. */
export const install = v.union(v.literal("docker"), v.literal("nixos"), v.literal("other"));

/**
 * What the media server last learned about Lar's releases (`UpdateCheck` in
 * `@lar-media/contracts/server-functions`): its release and install when it wrote the row, whether
 * its settings allow the check, the newer release GitHub named, when GitHub last answered, and
 * when the server asks next.
 */
export const updateCheckDocument = v.object({
  release: v.string(),
  install,
  /** False while the server's `LAR_UPDATE_CHECK` is off. */
  allowed: v.boolean(),
  /** GitHub's latest release while it is newer than `release`; null otherwise. */
  available: v.union(v.null(), v.string()),
  /** When GitHub last named its latest release, or said it has none; null before it first did. */
  checkedAt: v.union(v.null(), v.number()),
  nextAt: v.number(),
});

/** What the media server last learned about Lar's releases. */
export type UpdateCheck = Infer<typeof updateCheckDocument>;

/** Whether the admins leave the update check on: no row means on. */
export const updateChecksEnabled = async (db: DatabaseReader): Promise<boolean> =>
  (await db.query("updateCheckSettings").first())?.enabled ?? true;

/** The media server's row without Convex's own fields, or null before its first start. */
export const updateCheckOf = async (db: DatabaseReader): Promise<UpdateCheck | null> => {
  const row = await db.query("updateChecks").first();

  if (row === null) return null;

  return {
    release: row.release,
    install: row.install,
    allowed: row.allowed,
    available: row.available,
    checkedAt: row.checkedAt,
    nextAt: row.nextAt,
  };
};
