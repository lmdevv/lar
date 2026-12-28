import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader } from "../_generated/server";
import type { PayloadOf } from "../core/jobs/kinds";
import { enqueue } from "../core/jobs/queue";
import { activeJobFor, queuedCount } from "../core/jobs/store";
import type { JobCtx } from "../core/jobs/store";
import { inOrder } from "../core/lib/inOrder";
import { paginate } from "../core/lib/paginate";
import { anyDue } from "./garbage";
import { fieldsOf } from "./life";
import { batchesFrom, copyJob, copyVideo, holdsFor, libraryOf, readPhotos } from "./queue";
import { anyExpired } from "./uploads";

/**
 * What a photo job that ended without its last word leaves (ADR 0032): photos waiting for a job
 * that is gone, and videos whose copy nobody makes, as there was no room for it or its job is gone.
 * An hourly cron queues them again, a few at a time. The jobs themselves settle everything else.
 */

/** Batches one step looks at; one whose photos it queues again, at most 32, is its last. */
const BATCHES_PER_STEP = 20;

/** Videos one step looks at. */
const VIDEOS_PER_STEP = 50;

/**
 * Reading jobs waiting at which a step stops the sweep. The next hour's starts over, so batches late
 * in the queue wait for an hour that begins with fewer.
 */
const QUEUED_MAX = 200;

const readJob = (photo: Doc<"photos">, batch: string): PayloadOf<"photos.ingest"> => ({
  kind: "photos.ingest",
  batch,
  photoIds: [photo._id],
  libraryId: libraryOf(photo),
});

/** The job a photo waits for, to be read or to have its copy made; null when it waits for none. */
export const jobFor = (
  photo: Doc<"photos">,
): PayloadOf<"photos.ingest" | "photos.video"> | null => {
  if (photo.batch !== null) return readJob(photo, photo.batch);

  return photo.play === "processing" && photo.version !== null
    ? copyJob(photo, photo.version)
    : null;
};

/** The first photo waiting for a batch after `after` that was queued before `before`. */
const nextWaiting = (
  db: DatabaseReader,
  after: string | null,
  before: string,
): Promise<Doc<"photos"> | null> =>
  db
    .query("photos")
    .withIndex("by_batch", (q) => q.gt("batch", after).lt("batch", before))
    .first();

/**
 * Goes through up to `left` batches after `after`, as far as the first without a job, whose photos it
 * queues again, and answers the last batch it went through, or null once none is left. It skips from batch to
 * batch by the index, so a large library's queue costs a read or two for each 32 photos.
 */
const requeueBatches = async (
  ctx: JobCtx,
  after: string | null,
  before: string,
  left: number,
): Promise<string | null> => {
  if (left === 0) return after;

  const photo = await nextWaiting(ctx.db, after, before);
  const batch = photo?.batch ?? null;

  if (photo === null || batch === null) return null;

  if ((await activeJobFor(ctx.db, readJob(photo, batch))) === null) {
    const waiting = await ctx.db
      .query("photos")
      .withIndex("by_batch", (q) => q.eq("batch", batch))
      .collect();

    const holds = await holdsFor(ctx.db, libraryOf(photo));

    // One at a time, as one of them may be why no job got through them all.
    await readPhotos(
      ctx,
      waiting.filter(holds).map((one) => ({ before: one, after: fieldsOf(one) })),
      { together: 1 },
    );

    return batch;
  }

  return requeueBatches(ctx, batch, before, left - 1);
};

/** Queues photos again whose job ended without reading them, a step of batches at a time. */
export const photos = internalMutation({
  args: {
    after: v.union(v.string(), v.null()),
    /** Batches queued from the sweep's start on, which it leaves alone. */
    before: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { after, before }) => {
    const busy = (await queuedCount(ctx.db, "photos.ingest", QUEUED_MAX)) === QUEUED_MAX;
    const last = await requeueBatches(ctx, after, before, BATCHES_PER_STEP);

    if (last !== null && !busy) {
      await ctx.scheduler.runAfter(0, internal.photos.leftovers.photos, { after: last, before });
    }

    return null;
  },
});

/** Queues the copy of a video again whose job is gone. One that is missing waits for its file. */
const requeueVideo = async (ctx: JobCtx, photo: Doc<"photos">): Promise<void> => {
  if (photo.version === null || photo.shelf === "missing") return;

  if ((await activeJobFor(ctx.db, copyJob(photo, photo.version))) === null) {
    await copyVideo(ctx, photo);
  }
};

/** Queues the copies again that no job is making, a page of videos at a time. */
export const videos = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const found = await paginate(
      ctx.db,
      { table: "photos", index: "by_play", range: (q) => q.eq("play", "processing") },
      { numItems: VIDEOS_PER_STEP, cursor },
    );

    await inOrder(found.page, (photo) => requeueVideo(ctx, photo));

    if (!found.isDone) {
      await ctx.scheduler.runAfter(0, internal.photos.leftovers.videos, {
        cursor: found.continueCursor,
      });
    }

    return null;
  },
});

/**
 * Starts the hourly sweep, and queues the job that settles expired uploads and deletes unused files
 * when there are any.
 */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();

    if ((await anyDue(ctx.db, now)) || (await anyExpired(ctx.db, now))) {
      await enqueue(ctx, { kind: "photos.sweep" });
    }

    await ctx.scheduler.runAfter(0, internal.photos.uploads.forget, {});

    await ctx.scheduler.runAfter(0, internal.photos.leftovers.photos, {
      after: null,
      before: batchesFrom(now),
    });

    await ctx.scheduler.runAfter(0, internal.photos.leftovers.videos, { cursor: null });

    return null;
  },
});
