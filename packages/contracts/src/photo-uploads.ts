/**
 * How a client puts a file into its person's photo vault (ADR 0032), over the media service's
 * routes, as a session with `photos:edit`:
 *
 * 1. `POST PHOTO_UPLOADS_PATH` with a `PhotoFile` answers an `UploadStart`.
 * 2. `PATCH photoUploadPath(uploadId)` with `Upload-Offset`, `Content-Length`, and the file's bytes from
 *    there answers an `UploadProgress`, in file order until it is `done`. A chunk may have any part of
 *    what is left of the file, also all of it. What came of one that was cut off is kept.
 * 3. A chunk without bytes answers how far the upload is, whatever its `Upload-Offset`, and finishes
 *    it when all bytes are there: what to send after a dropped connection.
 * 4. `DELETE photoUploadPath(uploadId)` gives an unfinished upload up and frees its room, and answers
 *    an `UploadCancel`. A second one gets the 404 of an upload that is unknown.
 *
 * A client that speaks the IETF's resumable uploads (`draft-ietf-httpbis-resumable-upload`, interop
 * versions 3 to 6), as iOS does by itself for an upload task, sends all that is left of the file in one
 * `PATCH` with `Upload-Complete: ?1` and no `Upload-Offset`. It hears `104` with the address to resume
 * at, asks there with `HEAD` after a dropped connection, and goes on with a `PATCH`. For a file the
 * server has the first bytes of, that is `photoUploadPath(uploadId, from)`, and the headers' offsets
 * count from `from`. Those in a body are always of the whole file. `HEAD` ends an earlier request of
 * the same upload that still sends, and says `Upload-Complete: ?0` also when all bytes are there: the
 * empty `PATCH` that follows answers the photo. Where an earlier request does not end, the connection
 * closes without an answer, and the client asks again. A `PATCH` of the draft with an `Upload-Offset`
 * that does not say whether it ends the file does.
 *
 * An unfinished upload waits a day after its last use, and the receipt of one that is done a week.
 *
 * A refusal has a `CommandFailure` body, and these statuses beside a command's:
 *
 * - 409: the chunk does not start where the server's bytes end, which the body's `offset` says. For a
 *   start: the file does not fit in the limit on the person's photos, or too many uploads are
 *   unfinished.
 * - 423: another request is writing or finishing this upload. Ask again after `Retry-After`.
 * - 400: the chunk goes past the end of the file, or says that it ends the file and does not.
 * - 422: all bytes arrived and are not the file `sha256` names. The upload starts over from 0.
 * - 507: the server cannot keep the file. As `rate_limited` its disk has no room, which it may have
 *   for a smaller one. As `internal` its photos folder is not the one it knows, as when a disk is not
 *   mounted, or is on two disks, and no file can be kept. A chunk that runs may get one too, when the
 *   disk fills up, and what came until then is kept.
 * - 401: the session ended, also while a chunk runs.
 * - 408: a chunk stood still for too long.
 * - 404: the upload is unknown or expired. Start it again.
 */
import { Schema, Struct } from "effect";

import { CommandFailure } from "./errors";
import { PhotoId } from "./ids";
import { Bytes, EpochMillis } from "./units";

/** Where an upload starts. */
export const PHOTO_UPLOADS_PATH = "/api/photos/uploads";

/** The query parameter for the byte of the file that a resumable upload of its rest starts at. */
export const UPLOAD_FROM_PARAM = "from";

/** Where an upload's bytes go; with `from`, where those of the file's rest from that byte do. */
export const photoUploadPath = (uploadId: string, from = 0): string =>
  `${PHOTO_UPLOADS_PATH}/${encodeURIComponent(uploadId)}${from === 0 ? "" : `?${UPLOAD_FROM_PARAM}=${String(from)}`}`;

/** How many bytes of the file the server holds, or a chunk starts after. */
export const UPLOAD_OFFSET_HEADER = "upload-offset";

/**
 * How many bytes a client that sends a file in several chunks puts in each: few enough for a reverse
 * proxy's usual limit on a body, and to send again after a dropped connection.
 */
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

/** The longest name a file may have, in UTF-16 code units, as a photo keeps it. */
const NAME_MAX = 255;

/** The SHA-256 of a file, in lower-case hex. */
export const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

/** A file to upload, as its client knows it. */
export const PhotoFile = Schema.Struct({
  /** The file's own name, without its folders. It is shown, and never names a file on the server. */
  name: Schema.String.check(
    Schema.isMaxLength(NAME_MAX),
    Schema.isPattern(/^[^/\p{Cc}]+$/u, { message: "Expected a file name without a folder" }),
  ),
  bytes: Bytes.check(Schema.isGreaterThan(0)),
  /**
   * Left out by a client that cannot tell. With it the server says at once when the vault has the
   * file, goes on with an earlier upload of it, and checks what arrived.
   */
  sha256: Schema.optionalKey(Sha256),
  /** When the file was last changed, for a photo that does not say when it was taken. */
  modifiedAt: EpochMillis,
});

/** A file to upload. */
export interface PhotoFile extends Schema.Schema.Type<typeof PhotoFile> {}

/** The answer to a file: the vault has it, or the server takes it from `offset` on. */
export const UploadStart = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("have"),
    photoId: PhotoId,
    /** Whether the photo was in the trash and is out of it now. */
    restored: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("send"),
    uploadId: Schema.String,
    offset: Bytes,
    /** How many bytes to put in each chunk; a client may send more. */
    chunkBytes: Bytes,
  }),
]);

/** The answer to a file. */
export type UploadStart = typeof UploadStart.Type;

/** The end of an upload: the photo it became, or the one the vault `had` already. */
export const UploadDone = Schema.Struct({
  kind: Schema.Literal("done"),
  photoId: PhotoId,
  had: Schema.Boolean,
  restored: Schema.Boolean,
});

/** The end of an upload. */
export interface UploadDone extends Schema.Schema.Type<typeof UploadDone> {}

/** The answer to a chunk: how far the upload is, or its end. */
export const UploadProgress = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("more"), offset: Bytes }),
  UploadDone,
]);

/** The answer to a chunk. */
export type UploadProgress = typeof UploadProgress.Type;

/** The answer to giving an upload up: it is gone, or was done already and stays a photo. */
export const UploadCancel = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("cancelled") }),
  UploadDone,
]);

/** The answer to giving an upload up. */
export type UploadCancel = typeof UploadCancel.Type;

/** The body of a 409: where the server's copy of the file ends. */
export const UploadMoved = Schema.Struct({ ...CommandFailure.fields, offset: Bytes });

/** An upload as the core and the server know it: where its bytes go, and what they are to be. */
export const UploadFile = Schema.Struct({
  uploadId: Schema.String,
  vaultId: Schema.String,
  name: Schema.String,
  bytes: Bytes,
  sha256: Schema.NullOr(Schema.String),
});

/** An upload as the core and the server know it. */
export interface UploadFile extends Schema.Schema.Type<typeof UploadFile> {}

/** An original of a vault by what names its file. */
export const OriginalFile = UploadFile.mapFields(Struct.omit(["sha256"]));

/** An original of a vault by what names its file. */
export interface OriginalFile extends Schema.Schema.Type<typeof OriginalFile> {}

/** What the server found of an original that the core asked about: all of its bytes, or not. */
export const CheckedOriginal = Schema.Struct({ uploadId: Schema.String, whole: Schema.Boolean });

/** What the server found of an original that the core asked about. */
export interface CheckedOriginal extends Schema.Schema.Type<typeof CheckedOriginal> {}
