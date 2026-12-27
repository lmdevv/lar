/**
 * How a browser loads a photo (ADR 0032): its address on the media server, and the two things the
 * address carries. The pass is a personal ticket for all of a person's photos, which ends with their
 * session. The seal opens one rendition of one version of one photo, for that session alone, so an
 * address someone copies opens nothing but what it showed. The core signs both, and the media server
 * checks both, then asks the core whether the person may see the photo now.
 *
 * Plain TypeScript with no Effect import, as the core's Convex functions read it.
 */
import { TICKET_PARAM, constantTimeEqual, loadDerivedKeyRing, toBase64Url } from "./ticket";
import type { TicketKeysInvalid, TicketResult } from "./ticket";

/**
 * What a photo is shown with: a grid's small picture, a screen's large one, a video's copy that
 * browsers play, and the file itself.
 */
export const photoRenditions = ["thumb", "preview", "play", "original"] as const;

/** One of the files a photo is shown with. */
export type PhotoRendition = (typeof photoRenditions)[number];

/** The path of every photo's address on the media server, before its own parts. */
export const PHOTO_IMAGE_PATH = "/photos/image";

/**
 * The query parameter that names the album a photo is seen in, for a person who has it from there
 * alone. Nothing signs it: the core decides on each load whether that album lends them the photo.
 */
export const PHOTO_ALBUM_PARAM = "album";

/** What an address names a photo's version by while the server has made no pictures of it. */
const NO_VERSION = "0";

/** How an address names a photo's version, null for a photo with none. */
export const versionInAddress = (version: string | null): string => version ?? NO_VERSION;

/** One file of one photo, as its address names it. */
export interface PhotoFile {
  readonly photoId: string;
  /** The version as `versionInAddress` writes it. */
  readonly version: string;
  readonly rendition: PhotoRendition;
}

/**
 * The path of a photo's file on the media server, from a read of the photo: its id, its version, and
 * the seal of the rendition. `ticket` comes from `photos.images.pass`, and `albumId` is the album
 * the photo was read from, if it was.
 */
export const photoImagePath = (photo: {
  readonly photoId: string;
  readonly version: string | null;
  readonly rendition: PhotoRendition;
  readonly seal: string;
  readonly ticket: string;
  readonly albumId?: string;
}): string => {
  const query = new URLSearchParams({ [TICKET_PARAM]: photo.ticket });

  if (photo.albumId !== undefined) query.set(PHOTO_ALBUM_PARAM, photo.albumId);

  return [
    PHOTO_IMAGE_PATH,
    photo.photoId,
    versionInAddress(photo.version),
    photo.rendition,
    `${photo.seal}?${query.toString()}`,
  ].join("/");
};

/** Signs and checks seals with keys derived from `LAR_TICKET_KEYS`. Holds no key text. */
export interface PhotoSeals {
  /** The seal of `file` for one session: the same text for the same file, so its address is too. */
  readonly seal: (sessionId: string, file: PhotoFile) => Promise<string>;
  /** Whether `seal` is the one a listed key signs for `file` and this session. */
  readonly opens: (seal: string, sessionId: string, file: PhotoFile) => Promise<boolean>;
}

const SEAL_KEY_LABEL = "media photo seal v1";

/** The bytes of the HMAC a seal keeps: 128 bits, which no one guesses, in 22 characters. */
const SEAL_BYTES = 16;

const encoder = new TextEncoder();

/** No part of an address the server takes holds a line break, so no two files sign the same text. */
const signedText = (sessionId: string, { photoId, version, rendition }: PhotoFile) =>
  encoder.encode([sessionId, photoId, version, rendition].join("\n"));

/**
 * Reads the ticket key ring `text` (`LAR_TICKET_KEYS`) and derives the seal keys from it. The core
 * signs with them and the media server checks with them; both already hold the ring.
 */
export const loadPhotoSeals = async (
  text: string,
): Promise<TicketResult<PhotoSeals, TicketKeysInvalid>> => {
  const ring = await loadDerivedKeyRing(text, SEAL_KEY_LABEL);

  if (!ring.ok) return ring;
  const { keys, signingKeyId } = ring.value;

  const signWith = async (
    keyId: string,
    sessionId: string,
    file: PhotoFile,
  ): Promise<string | null> => {
    const key = keys.get(keyId);

    if (key === undefined) return null;
    const mac = await crypto.subtle.sign("HMAC", key, signedText(sessionId, file));

    return `${keyId}.${toBase64Url(new Uint8Array(mac, 0, SEAL_BYTES))}`;
  };

  const seal: PhotoSeals["seal"] = async (sessionId, file) => {
    const signed = await signWith(signingKeyId, sessionId, file);

    if (signed === null) throw new Error("The signing key is missing from its own ring");

    return signed;
  };

  const opens: PhotoSeals["opens"] = async (given, sessionId, file) => {
    const expected = await signWith(given.split(".", 1)[0] ?? "", sessionId, file);

    return expected !== null && constantTimeEqual(given, expected);
  };

  return { ok: true, value: Object.freeze({ seal, opens }) };
};
