import { Schema } from "effect";

import { EpisodeId, LibraryId, MediaFileId, ProfileId, TitleId, UserId } from "../ids";
import { MAX_SEGMENTS } from "../segments";
import { Bytes, EpochMillis, Milliseconds } from "../units";
import { ExternalIds, LibraryKind, LibraryRoots, MetadataOverrides, TitleKind } from "./catalog";
import { MediaSegment } from "./segments";
import { ImportPhase, PathMapping, PlannedLibraryAccess } from "./migration";

/**
 * Source credentials sealed by the media service with AES-256-GCM under a key derived from its
 * `LAR_SERVICE_API_KEY`. Convex stores only the key's hash, so neither Convex nor a backup can
 * open them. Base64url fields.
 */
export const SealedCredentials = Schema.Struct({
  version: Schema.Literal(1),
  nonce: Schema.String,
  ciphertext: Schema.String,
});

/** Sealed source credentials. */
export interface SealedCredentials extends Schema.Schema.Type<typeof SealedCredentials> {}

/** A mapped source user in a stored plan. */
export const PlannedUser = Schema.Struct({
  sourceUserId: Schema.String,
  profileId: ProfileId,
  history: Schema.Literals(["full", "plays"]),
});

/** A source user as a migration plan maps them. */
export interface PlannedUser extends Schema.Schema.Type<typeof PlannedUser> {}

/** A library the import adds or reuses, with folders on this host. */
export const PlannedLibrary = Schema.Struct({
  name: Schema.String,
  kind: LibraryKind,
  roots: LibraryRoots,
  /** Who sees the library if the import adds it. */
  access: PlannedLibraryAccess,
});

/** A source library as a migration plan imports it. */
export interface PlannedLibrary extends Schema.Schema.Type<typeof PlannedLibrary> {}

const matchedFile = {
  fileId: MediaFileId,
  path: Schema.String,
  mtimeMs: EpochMillis,
  sizeBytes: Bytes,
  durationMs: Milliseconds,
};

/** A batch entry tied to the exact scan that matched the source file. */
export const SegmentImport = Schema.Struct({
  ...matchedFile,
  segments: Schema.Array(MediaSegment).check(Schema.isMaxLength(MAX_SEGMENTS)),
});

/** Empty segments advance past a file for which the source supplied no usable markers. */
export interface SegmentImport extends Schema.Schema.Type<typeof SegmentImport> {}

/** A Lar Movies file with what matching needs: its title's provider IDs and episode numbers. */
export const CatalogFile = Schema.Struct({
  ...matchedFile,
  libraryId: LibraryId,
  missing: Schema.Boolean,
  titleId: TitleId,
  kind: TitleKind,
  externalIds: ExternalIds,
  episodeId: Schema.NullOr(EpisodeId),
  seasonNumber: Schema.NullOr(Schema.Int),
  episodeNumber: Schema.NullOr(Schema.Int),
});

/** A Lar Movies file for matching. */
export interface CatalogFile extends Schema.Schema.Type<typeof CatalogFile> {}

/** A profile's progress on one item, for spotting conflicts in a dry run. */
export const LocalProgress = Schema.Struct({
  titleId: TitleId,
  episodeId: Schema.NullOr(EpisodeId),
  watched: Schema.Boolean,
  positionMs: Milliseconds,
  lastPlayedAt: EpochMillis,
});

/** A profile's progress on one item. */
export interface LocalProgress extends Schema.Schema.Type<typeof LocalProgress> {}

/**
 * One matched item's watch state for one profile. Writing it twice changes nothing: watched marks
 * stay set, play counts keep the larger value, the position applies only when the source played
 * the item more recently than Lar Movies did, and favorites are added once.
 */
export const WatchStateImport = Schema.Struct({
  profileId: ProfileId,
  titleId: TitleId,
  /** The episode for shows; null for movies, and for a show itself (favorites only). */
  episodeId: Schema.NullOr(EpisodeId),
  fileId: Schema.NullOr(MediaFileId),
  watched: Schema.Boolean,
  positionMs: Milliseconds,
  playCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lastPlayedAt: Schema.NullOr(EpochMillis),
  favorite: Schema.Boolean,
});

/** One matched item's watch state for one profile. */
export interface WatchStateImport extends Schema.Schema.Type<typeof WatchStateImport> {}

/** A source collection with its matched titles. Re-importing replaces its members. */
export const CollectionImport = Schema.Struct({
  /** Stable across runs: the source, its server ID, and the collection's ID there. */
  sourceKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  name: Schema.String,
  sortName: Schema.NullOr(Schema.String),
  titleIds: Schema.Array(TitleId).check(Schema.isMaxLength(1000)),
});

/** A source collection with its matched titles. */
export interface CollectionImport extends Schema.Schema.Type<typeof CollectionImport> {}

/** Metadata fields an admin locked or customised on the source, for one matched title. */
export const OverrideImport = Schema.Struct({
  titleId: TitleId,
  overrides: MetadataOverrides,
  /**
   * The source's provider IDs. They fill IDs the title lacks (never replacing one), and a title
   * nobody matched yet gets a metadata refresh, so it matches at once.
   */
  externalIds: Schema.optionalKey(ExternalIds),
});

/** Locked source metadata and provider IDs for one matched title. */
export interface OverrideImport extends Schema.Schema.Type<typeof OverrideImport> {}

/**
 * Where an import into the core resumes: the phase, the unit within it (the user index while
 * importing watch state, the member index of the current collection), and the cursor (the planned
 * library's index, the item index within the user, or the collection or title index).
 */
export const ImportCheckpoint = Schema.Struct({
  phase: ImportPhase,
  afterFileId: Schema.optionalKey(MediaFileId),
  unit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/** Where an import into the core resumes. */
export interface ImportCheckpoint extends Schema.Schema.Type<typeof ImportCheckpoint> {}

/** What an import into the core has written so far. */
export const ImportedCounts = Schema.Struct({
  librariesAdded: Schema.Int,
  watched: Schema.Int,
  inProgress: Schema.Int,
  favorites: Schema.Int,
  collections: Schema.Int,
  overrides: Schema.Int,
  /** Items where the core kept its own, more recent progress. */
  keptLocal: Schema.Int,
  unmatched: Schema.Int,
});

/** What an import into the core has written so far. */
export interface ImportedCounts extends Schema.Schema.Type<typeof ImportedCounts> {}

/**
 * Everything an import into the core needs to run again after a restart. The credentials are
 * sealed by the server under its own key, so neither the core nor a backup can open them.
 */
export const ImportPlan = Schema.Struct({
  sourceUrl: Schema.String.check(Schema.isMaxLength(2048)),
  credentials: SealedCredentials,
  users: Schema.Array(
    Schema.Struct({
      sourceUserId: Schema.String,
      userId: UserId,
      history: Schema.Literals(["full", "plays"]),
    }),
  ).check(Schema.isMaxLength(200)),
  pathMappings: Schema.Array(PathMapping).check(Schema.isMaxLength(50)),
  /**
   * The source's libraries and their folders on this host, which the import covers with
   * libraries, adding libraries of up to 16 folders for the folders no library covers yet, shared
   * as the source showed it: with everyone, or with the plan's users at `users` (indexes into
   * `users`) and every current owner and admin.
   */
  libraries: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      roots: Schema.Array(Schema.String),
      access: Schema.Union([
        Schema.Struct({ kind: Schema.Literal("everyone") }),
        Schema.Struct({ kind: Schema.Literal("users"), users: Schema.Array(Schema.Int) }),
      ]),
    }),
  ).check(Schema.isMaxLength(50)),
});

/** Everything an import into the core needs to run again after a restart. */
export interface ImportPlan extends Schema.Schema.Type<typeof ImportPlan> {}

/**
 * One matched item's watch state for one core user. Writing it again changes nothing: watched
 * marks stay set, a position applies only when the source played the item more recently than the
 * core did, and a favorite joins the user's list once.
 */
export const ImportWatchItem = Schema.Struct({
  userId: UserId,
  titleId: TitleId,
  /** The episode for shows; null for movies, and for a show itself (favorites only). */
  episodeId: Schema.NullOr(EpisodeId),
  fileId: Schema.NullOr(MediaFileId),
  watched: Schema.Boolean,
  positionMs: Milliseconds,
  /** A play count above 0 counts the item as played; the core keeps no count. */
  playCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lastPlayedAt: Schema.NullOr(EpochMillis),
  favorite: Schema.Boolean,
});

/** One matched item's watch state for one core user. */
export interface ImportWatchItem extends Schema.Schema.Type<typeof ImportWatchItem> {}
