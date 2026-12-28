import { photoRenditions, versionInAddress } from "@lar-media/contracts/photo-seal";
import { PERSONAL_TICKET_MAX_MS } from "@lar-media/contracts/ticket";
import { v } from "convex/values";

import { register } from "../../commands/photos/images";
import type { Id } from "../_generated/dataModel";
import { personOf } from "../core/auth/caller";
import { fail } from "../core/lib/errors";
import { serverQuery } from "../core/lib/serverFacing";
import { reachOf } from "../core/permissions/grants";
import { liveSession } from "../core/sessions";
import { issuePersonalTicket } from "../core/tickets";
import { placesOf, views } from "./access";
import { foldersFor, photoToRead, toRead } from "./ingest";
import { lendingFor } from "./lending";
import { shownBy } from "./live";
import { offers } from "./renditions";

/**
 * How long every call of a session answers the same pass, half of what a pass lasts: a browser that
 * loads a page again finds its pictures under the addresses it kept them by, and a pass has three hours
 * left when it is given, or as long as the session has when that is less.
 */
const SAME_PASS_MS = PERSONAL_TICKET_MAX_MS / 2;

/**
 * The most files one call decides. Each may be lent by an album of its own, which costs 25 reads at
 * most: the file, the photo whose clip it is, its vault, its entry, its lender with their grant, and
 * the album with up to 18 grants of the caller's. So 100 stay within about 2,500 of Convex's 4,096 a
 * call (ADR 0013).
 */
const ASKED_MAX = 100;

export const { pass } = register({
  pass: async (ctx, _args, caller) => {
    const { ticket, expiresAt } = await issuePersonalTicket(ctx, caller, {
      resource: { kind: "photos", id: caller.userId },
      purpose: "image",
      sameForMs: SAME_PASS_MS,
    });

    return { ticket, expiresAt };
  },
});

/**
 * Which of up to 100 photo files a person may load now, for the media server to ask before it sends
 * any byte of one (ADR 0032): the answer to each in the order asked, and null alike for one that is
 * gone, that the person may not see, that is of another version, or that the photo does not offer.
 * `albumId` names the album they see it in, null for their own places; what an album lends is never
 * the original. The clip of a Live Photo is decided as the photo is, by where that is and what lends
 * it. An original's answer says where the file is. Every answer is null once the session has ended.
 */
export const visible = serverQuery({
  args: {
    userId: v.string(),
    sessionId: v.string(),
    files: v.array(
      v.object({
        photoId: v.string(),
        version: v.string(),
        rendition: v.union(...photoRenditions.map((rendition) => v.literal(rendition))),
        albumId: v.union(v.string(), v.null()),
      }),
    ),
  },
  returns: v.array(
    v.union(
      v.object({ kind: v.literal("made") }),
      v.object({ kind: v.literal("original"), photo: photoToRead }),
      v.null(),
    ),
  ),
  handler: async (ctx, { userId, sessionId, files }) => {
    if (files.length > ASKED_MAX) return fail("invalid_args", `Ask for at most ${ASKED_MAX} files`);

    const id = ctx.db.normalizeId("authSessions", sessionId);
    const live = id === null ? null : await liveSession(ctx.db, id, Date.now());
    const caller = live === null ? null : personOf(live);

    if (caller === null || caller.userId !== userId) return files.map(() => null);

    const reach = await reachOf(ctx.db, caller);
    const places = placesOf(ctx.db, reach);
    const lending = lendingFor(ctx.db, reach, places);
    const folders = new Map<Id<"libraries">, ReturnType<typeof foldersFor>>();

    /** The folders of the library a photo is in, read once a library. */
    const foldersOf = (libraryId: Id<"libraries">) => {
      const found = folders.get(libraryId) ?? foldersFor(ctx.db, libraryId);

      folders.set(libraryId, found);

      return found;
    };

    return Promise.all(
      files.map(async ({ photoId, version, rendition, albumId }) => {
        const known = ctx.db.normalizeId("photos", photoId);
        const photo = known === null ? null : await ctx.db.get(known);

        if (
          photo === null ||
          versionInAddress(photo.version) !== version ||
          !offers(photo, rendition)
        ) {
          return null;
        }

        const place = await places(photo.place);

        if (!views(caller, place)) {
          const album = albumId === null ? null : ctx.db.normalizeId("photoAlbums", albumId);

          return rendition !== "original" &&
            album !== null &&
            (await lending.lentIn(album, await shownBy(ctx.db, photo))) !== null
            ? { kind: "made" as const }
            : null;
        }

        if (rendition !== "original") return { kind: "made" as const };

        return {
          kind: "original" as const,
          photo: toRead(photo, place.kind === "library" ? await foldersOf(place.doc._id) : []),
        };
      }),
    );
  },
});
