/**
 * Where downloads live on this iPhone, under the app's documents folder, which iOS keeps:
 * `downloads/<server>/<person>/` holds the store (`index.json`) and one folder per download with
 * its video, WebVTT subtitles, picture, and its own copy of its row (`download.json`). While its
 * video is downloading, the folder holds the bytes kept so far (`video.<ext>.part`) and the pieces
 * of it in flight (`piece-<from>-<stamp>`). A download
 * being removed has its folder moved to `removal+<stamp>+<id>` until the core forgets it, and a
 * person who signed out has a `signed-out+<stamp>` folder until every download added before it is
 * removed. `downloads/` is excluded from backup, which covers everything in it.
 * Names come only from IDs, never from titles, so they are always safe file names.
 */

const segment = (text: string): string => text.replace(/[^\w.-]/gu, "_");

/** The folder of every person's downloads on every server, in the documents folder. */
export const DOWNLOADS_FOLDER = "downloads";

/** The folder of one person's downloads on one server, relative to the documents folder. */
export const accountFolder = (mediaUrl: string, userId: string): string =>
  `${DOWNLOADS_FOLDER}/${segment(mediaUrl.replace(/^https?:\/\//u, "").replace(/\/+$/u, ""))}/${segment(userId)}`;

/** The store's file name in the person's folder. */
export const STORE_FILE = "index.json";

/**
 * The file a new copy of `path` is written to before it moves over `path`, so a crash leaves the
 * old file or the new one, never part of one.
 */
export const nextOf = (path: string): string => `${path}.new`;

/** Where a store that could not be read is kept, beside the one rebuilt in its place. */
export const UNREADABLE_STORE_FILE = "index.unreadable.json";

/** A download's own copy of its row, in its folder, from which an unreadable store is rebuilt. */
export const RECORD_FILE = "download.json";

/** The folder of one download inside its person's folder. */
export const itemFolder = (downloadId: string): string => segment(downloadId);

/** A file of one download, relative to its person's folder. */
export const itemPath = (downloadId: string, file: string): string =>
  `${itemFolder(downloadId)}/${file}`;

const REMOVAL_NAME = /^removal\+(?<stamp>\d+)\+(?<id>[^+]+)$/u;

/**
 * The name of the folder that records a removal of download `downloadId`, made at `stamp`, in
 * milliseconds since the epoch. A download's folder name never holds a `+`, so a removal's folder
 * is never taken for one, and the ID and the stamp come back from the name whole.
 */
export const removalFolder = (downloadId: string, stamp: number): string =>
  `removal+${String(stamp)}+${encodeURIComponent(downloadId)}`;

/** The download ID a removal's folder was made for, and when. */
export interface RemovalName {
  readonly id: string;
  readonly stamp: number;
}

/** The download ID and stamp the removal's folder `name` was made with; null when `name` is not one. */
export const removalNamed = (name: string): RemovalName | null => {
  const groups = REMOVAL_NAME.exec(name)?.groups;
  const encoded = groups?.["id"];
  const stamp = Number(groups?.["stamp"]);

  if (encoded === undefined || !Number.isSafeInteger(stamp)) return null;

  try {
    return { id: decodeURIComponent(encoded), stamp };
  } catch {
    return null;
  }
};

const SIGNED_OUT_NAME = /^signed-out\+(?<stamp>\d+)$/u;

/**
 * The name of the folder that records the person signing out of this iPhone at `stamp`, in
 * milliseconds since the epoch on the engine's clock: every download added before it is to be
 * removed. Neither a download's folder nor a removal's folder has this form.
 */
export const signedOutFolder = (stamp: number): string => `signed-out+${String(stamp)}`;

/** When the sign-out whose folder is `name` was recorded; null when `name` is not one. */
export const signedOutNamed = (name: string): number | null => {
  const stamp = Number(SIGNED_OUT_NAME.exec(name)?.groups?.["stamp"]);

  return Number.isSafeInteger(stamp) ? stamp : null;
};

/** The video's file name, by its container, so AVPlayer reads it by its extension. */
export const videoFile = (container: "mp4" | "mov"): string => `video.${container}`;

/**
 * The file a video's bytes collect in, from its first byte, until they are whole and it moves to
 * `videoFile`. Nothing plays or lists it.
 */
export const partialFile = (container: "mp4" | "mov"): string => `${videoFile(container)}.part`;

/** Whether the file `name` in a download's folder is a partial video, of any container. */
export const isPartialFile = (name: string): boolean => /^video\.\w+\.part$/u.test(name);

/** The file one piece of a video, from byte `from`, lands in before it joins the partial file. */
export const pieceFile = (from: number, stamp: number): string =>
  `piece-${String(from)}-${String(stamp)}`;

/** Whether the file `name` in a download's folder is a piece in flight, or one a stop left. */
export const isPieceFile = (name: string): boolean => name.startsWith("piece-");

/** A text subtitle's file name, by its track ID. */
export const subtitleFile = (trackId: string): string => `subtitle-${segment(trackId)}.vtt`;

/** The picture shown for a download offline. */
export const ARTWORK_FILE = "artwork.jpg";
