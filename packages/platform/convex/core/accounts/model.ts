import { v } from "convex/values";

/**
 * The ordered stages of permanent account deletion cleanup. Each stage deletes or transfers
 * bounded batches of rows referencing the deleted user before advancing to the next stage.
 * `plays` precedes listening stats (`trackPlays`, `albumPlays`, `artistPlays`) inside the `music`
 * stage so the listening catch-up cron cannot recreate deleted stats rows.
 */
export const accountDeletionStages = [
  "authSessions",
  "apiKeys",
  "deviceGrants",
  "invites",
  "resetLinks",
  "tileApprovals",
  "unlockStrikes",
  "deviceSettings",
  "downloads",
  "shareLinks",
  "grants",
  "movies",
  "music",
  "photos",
  "done",
] as const;

/** One stage of an account deletion cleanup run. */
export type AccountDeletionStage = (typeof accountDeletionStages)[number];

/** `AccountDeletionStage` as a Convex validator. */
export const accountDeletionStage = v.union(
  ...accountDeletionStages.map((stage) => v.literal(stage)),
);

/**
 * Durable cleanup state for one permanently deleted account. Holds only the opaque user id,
 * timestamps, current stage, and row count, never a username, password, or personal content.
 */
export const accountDeletionDocument = v.object({
  userId: v.id("users"),
  startedAt: v.number(),
  stage: accountDeletionStage,
  cleaned: v.number(),
  updatedAt: v.number(),
  completedAt: v.optional(v.number()),
  scheduledId: v.optional(v.id("_scheduled_functions")),
});
