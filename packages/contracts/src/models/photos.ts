/**
 * Photos as the server and the core's photo functions (`photos/scanner:*`, `photos/ingest:*`,
 * `photos/video:*`) tell each other of them (ADR 0032).
 */
import { Schema } from "effect";

import { PhotoId } from "../ids";
import { Bytes, EpochMillis, Milliseconds } from "../units";

/** A photo or video file a scan found in a library's folder. */
export const ScannedPhoto = Schema.Struct({
  path: Schema.String,
  bytes: Bytes,
  mtimeMs: Schema.Finite,
});

/** A photo or video file a scan found in a library's folder. */
export interface ScannedPhoto extends Schema.Schema.Type<typeof ScannedPhoto> {}

/** What the core knows of a library's file, for a scan to tell what changed. */
export const KnownPhoto = Schema.Struct({
  ...ScannedPhoto.fields,
  /** Whether the last scan did not find it. */
  missing: Schema.Boolean,
  /** Whether it still has to be read, and no job is going to. */
  unread: Schema.Boolean,
  /** Whether a job had no permission to read it. */
  denied: Schema.Boolean,
});

/** What the core knows of a library's file. */
export interface KnownPhoto extends Schema.Schema.Type<typeof KnownPhoto> {}

/** Where the original of a photo is. */
export const PhotoSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: Schema.String,
    mtimeMs: Schema.Finite,
    /** The folders of its library, one of which holds it. */
    folders: Schema.Array(Schema.String),
  }),
  /** In a vault, where `originalPath` says. */
  Schema.Struct({
    kind: Schema.Literal("upload"),
    vaultId: Schema.String,
    uploadId: Schema.String,
  }),
]);

/** Where the original of a photo is. */
export type PhotoSource = typeof PhotoSource.Type;

/** A photo a job reads. */
export const PhotoToRead = Schema.Struct({
  photoId: PhotoId,
  /** The file's name as its owner knows it, which may hold its date. */
  name: Schema.String,
  bytes: Bytes,
  /** When the file was last changed where it came from. */
  modifiedAt: EpochMillis,
  source: PhotoSource,
});

/** A photo a job reads. */
export interface PhotoToRead extends Schema.Schema.Type<typeof PhotoToRead> {}

/**
 * A photo file a person may load: one the server made, in the photo's folder of the version asked
 * for, or the photo's own file.
 */
export const VisiblePhoto = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("made") }),
  Schema.Struct({ kind: Schema.Literal("original"), photo: PhotoToRead }),
]);

/** A photo file a person may load. */
export type VisiblePhoto = typeof VisiblePhoto.Type;

/** What a photo's file was read into, beside the pictures made from it. */
export const PhotoFacts = Schema.Struct({
  kind: Schema.Literals(["image", "video"]),
  /** The wall-clock time where it was taken, written as if that were UTC. */
  takenAt: Schema.Int,
  takenOffset: Schema.NullOr(Schema.Int),
  takenFrom: Schema.Literals(["exif", "filename", "modified"]),
  width: Schema.Int,
  height: Schema.Int,
  durationMs: Schema.NullOr(Milliseconds),
  /** A ThumbHash in base64. */
  blur: Schema.String,
  camera: Schema.NullOr(
    Schema.Struct({
      make: Schema.NullOr(Schema.String),
      model: Schema.NullOr(Schema.String),
      lens: Schema.NullOr(Schema.String),
    }),
  ),
  position: Schema.NullOr(Schema.Struct({ lat: Schema.Finite, lng: Schema.Finite })),
  /** What an iPhone writes into both files of a Live Photo, to join them; null for any other file. */
  liveId: Schema.NullOr(Schema.String),
});

/** What a photo's file was read into. */
export interface PhotoFacts extends Schema.Schema.Type<typeof PhotoFacts> {}

/**
 * What came of reading one photo: its facts; that it failed, which the core tries again a few times;
 * that Lar has no permission to read a library's file, or that the file changed or went away while
 * it was read, both of which the library's next scan settles.
 */
export const PhotoReading = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("ready"), facts: PhotoFacts }),
  Schema.Struct({ outcome: Schema.Literal("failed") }),
  Schema.Struct({ outcome: Schema.Literal("denied") }),
  Schema.Struct({ outcome: Schema.Literal("left") }),
]);

/** What came of reading one photo. */
export type PhotoReading = typeof PhotoReading.Type;
