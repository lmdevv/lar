import { v } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { endHeld, leaseAnswer, withJobLease } from "../core/jobs/held";
import type { PayloadOf } from "../core/jobs/kinds";
import { lease } from "../core/jobs/model";
import { serverMutation } from "../core/lib/serverFacing";
import { nullable } from "../movies/validators";
import { foldersFor, photoToRead, toRead } from "./ingest";
import { fieldsOf } from "./life";
import type { PhotoFields } from "./life";
import { copyVideo, holdsFor, TRIES_MAX } from "./queue";
import { movePhotos } from "./write";

/**
 * What the server's `photos.video` job calls (ADR 0032): it makes `play.mp4`, the copy of a video
 * that browsers play, for one version of the video, and nothing once the video has another.
 */

/** The video the held job is for, while its file is there and it waits for a copy of this version. */
const videoOf = async (
  db: DatabaseReader,
  { photoId, version, libraryId }: PayloadOf<"photos.video">,
): Promise<Doc<"photos"> | null> => {
  const photo = await db.get(photoId);

  return photo?.version === version &&
    photo.play === "processing" &&
    photo.shelf !== "missing" &&
    (await holdsFor(db, libraryId))(photo)
    ? photo
    : null;
};

/** The video to copy, or null when it was deleted, or its file changed or went away, since. */
export const target = serverMutation({
  args: { lease },
  returns: leaseAnswer(nullable(photoToRead)),
  handler: (ctx, { lease: held }) =>
    withJobLease(ctx, ["photos.video"], held, async ({ payload }) => {
      const photo = await videoOf(ctx.db, payload);

      return {
        outcome: "held" as const,
        value: photo === null ? null : toRead(photo, await foldersFor(ctx.db, payload.libraryId)),
      };
    }),
});

/** What came of a copy, by the message or error its job ends with. */
const ENDED = {
  made: "Made a copy that browsers play",
  failed: "A copy of the video could not be made",
  denied: "Lar has no permission to read the video's file",
  left: "The video's file changed or went away",
  "no-room": "There is too little room for a copy now",
} as const;

/** What `copy` makes of its video; null for no change. */
const settled = (photo: Doc<"photos">, copy: keyof typeof ENDED): PhotoFields | null => {
  const tries = photo.tries + 1;

  if (copy === "no-room") return null;

  if (copy === "left") return { ...fieldsOf(photo), play: null };

  if (copy === "failed" && tries < TRIES_MAX) return { ...fieldsOf(photo), tries };

  return {
    ...fieldsOf(photo),
    tries: 0,
    denied: copy === "denied",
    play: copy === "made" ? "ready" : "failed",
  };
};

/**
 * Ends the held job with what came of its copy. A video that waits for this copy no more takes
 * nothing from it.
 *
 * - `failed`: it is tried three times in all, as a photo is, each in a job of its own, and then the
 *   video has none.
 * - `denied`: the server has no permission to read the original. The video has none until a scan can
 *   open the file, and then is read again.
 * - `left`: the original changed or went away. The library's next scan asks for the copy again.
 * - `no-room`: the video waits, and the hourly sweep asks again (`leftovers.ts`), so a video too large
 *   for the disk holds up no other.
 */
export const settle = serverMutation({
  args: {
    lease,
    copy: v.union(
      v.literal("made"),
      v.literal("failed"),
      v.literal("denied"),
      v.literal("left"),
      v.literal("no-room"),
    ),
  },
  returns: leaseAnswer(v.null()),
  handler: (ctx, { lease: held, copy }) =>
    withJobLease(ctx, ["photos.video"], held, async ({ payload }) => {
      const photo = await videoOf(ctx.db, payload);

      const message = photo === null ? "The video changed or was deleted" : ENDED[copy];

      await endHeld(
        ctx,
        held,
        photo !== null && (copy === "failed" || copy === "denied")
          ? { outcome: "failed", error: message, retry: false }
          : { outcome: "succeeded", message },
      );

      const after = photo === null ? null : settled(photo, copy);

      if (photo !== null && after !== null) {
        await movePhotos(ctx, [{ before: photo, after }]);
        await copyVideo(ctx, { ...after, _id: photo._id });
      }

      return { outcome: "held" as const, value: null };
    }),
});
