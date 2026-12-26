import { versionInAddress } from "@lar-media/contracts/photo-seal";
import type { PhotoRendition } from "@lar-media/contracts/photo-seal";

import type { Doc, Id } from "../_generated/dataModel";
import { photoSeals } from "../core/tickets";

/**
 * Whether the server has `rendition` of a photo to serve: its pictures once it was read, a video's
 * copy once it was made, and the file itself while it is in its place. One rule for the seals a read
 * gives and for each request that brings one back.
 */
export const offers = (photo: Doc<"photos">, rendition: PhotoRendition): boolean => {
  if (photo.shelf === "purging") return false;

  if (rendition === "original") return photo.shelf !== "missing";

  return photo.version !== null && (rendition !== "play" || photo.play === "ready");
};

const sealed = async (
  sessionId: Id<"authSessions">,
  photo: Doc<"photos">,
  rendition: PhotoRendition,
): Promise<string | null> =>
  offers(photo, rendition)
    ? (await photoSeals()).seal(sessionId, {
        photoId: photo._id,
        version: versionInAddress(photo.version),
        rendition,
      })
    : null;

/** The seals of the pictures a list shows, for one session, and null for one there is none of. */
export const pictureSeals = async (sessionId: Id<"authSessions">, photo: Doc<"photos">) => {
  const [thumb, preview] = await Promise.all([
    sealed(sessionId, photo, "thumb"),
    sealed(sessionId, photo, "preview"),
  ]);

  return { thumb, preview };
};

/** The seals of a video's copy and of the file itself, as `pictureSeals`. */
export const fileSeals = async (sessionId: Id<"authSessions">, photo: Doc<"photos">) => {
  const [play, original] = await Promise.all([
    sealed(sessionId, photo, "play"),
    sealed(sessionId, photo, "original"),
  ]);

  return { play, original };
};
