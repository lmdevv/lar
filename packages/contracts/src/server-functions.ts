/**
 * The core's server functions: the Convex functions behind the `media-service` guard that only the
 * server calls, signed in as its service principal (ADR 0010). They never reach the SDK's methods
 * or the CLI. Each declaration names the function and the schemas of what it takes and answers,
 * in the shape the SDK's platform client runs (`Platform.Client`).
 */
import { Schema } from "effect";

import type { FunctionPath } from "./command";
import {
  ApiKeyId,
  ArtistId,
  BackupId,
  EpisodeId,
  JobId,
  LibraryId,
  MediaFileId,
  OAuthAuthRequestId,
  OAuthClientId,
  PersonId,
  PhotoGarbageId,
  PhotoId,
  TitleId,
  TrackId,
  UserId,
} from "./ids";
import { Artwork, ExternalIds, SavedSubtitle, TitleKind } from "./models/catalog";
import { BackupArchive, BackupTrigger, MigrationSource } from "./models/jobs";
import {
  ArtistArtworkFound,
  ArtistArtworkSlot,
  ArtistArtworkTarget,
  ArtistSidecarSync,
  KnownArtistSidecar,
  KnownTrack,
  LrclibAnswer,
  ResolvedTrack,
  ScannedLyrics,
  ScannedTrack,
} from "./models/music";
import { KnownPhoto, PhotoReading, PhotoToRead, ScannedPhoto, VisiblePhoto } from "./models/photos";
import {
  CheckedOriginal,
  OriginalFile,
  UploadCancel,
  UploadDone,
  UploadFile,
} from "./photo-uploads";
import { ImportId } from "./models/migration";
import {
  CatalogFile,
  CollectionImport,
  ImportCheckpoint,
  ImportPlan,
  ImportWatchItem,
  ImportedCounts,
  LocalProgress,
  OverrideImport,
  SegmentImport,
} from "./models/migration-service";
import {
  IndexedFile,
  ReprobedFile,
  ResolvedFile,
  ScannedCollection,
  ScannedCredit,
  ScannedEpisode,
  ScannedExtra,
  ScannedItem,
  ScannedPersonDetails,
  ScannedTitle,
  UpsertedFile,
} from "./models/scan";
import { MediaSegment } from "./models/segments";
import { photoRenditions } from "./photo-seal";
import { Install } from "./release";
import { TrickplayManifest } from "./trickplay";
import { Bytes, EpochMillis } from "./units";

/** One server function: its Convex function and the schemas of its arguments and answer. */
export interface ServerFunction<
  Kind extends "query" | "mutation",
  Args extends Schema.Top,
  Result extends Schema.Top,
> {
  /** A name for logs and errors, such as `core.jobs.claim`. */
  readonly name: string;
  readonly kind: Kind;
  readonly path: FunctionPath;
  readonly args: Args;
  readonly result: Result;
}

const serverQuery = <Args extends Schema.Top, Result extends Schema.Top>(
  declaration: Omit<ServerFunction<"query", Args, Result>, "kind">,
): ServerFunction<"query", Args, Result> => ({ ...declaration, kind: "query" });

const serverMutation = <Args extends Schema.Top, Result extends Schema.Top>(
  declaration: Omit<ServerFunction<"mutation", Args, Result>, "kind">,
): ServerFunction<"mutation", Args, Result> => ({ ...declaration, kind: "mutation" });

/** A held job attempt. `attempt` is the fencing token every lease-checked call carries. */
export const Lease = Schema.Struct({ jobId: JobId, attempt: Schema.Int });

/** A held job attempt. */
export interface Lease extends Schema.Schema.Type<typeof Lease> {}

/** What a lease-checked call answers: its value while the lease holds, or why the worker stops. */
export const LeaseAnswer = <Value extends Schema.Top>(value: Value) =>
  Schema.Union([
    Schema.Struct({ outcome: Schema.Literal("held"), value }),
    Schema.Struct({ outcome: Schema.Literal("canceled") }),
    Schema.Struct({ outcome: Schema.Literal("lost") }),
  ]);

/** The content domains, each with its own worker pools (ADR 0014). */
export const ContentDomain = Schema.Literals(["movies", "music", "photos"]);

/** A content domain. */
export type ContentDomain = typeof ContentDomain.Type;

/** The tags an LRCLIB lookup asks with: a song's artist, title, and album, and its whole seconds. */
export const LyricsQuery = Schema.Struct({
  artist: Schema.String,
  title: Schema.String,
  album: Schema.String,
  durationS: Schema.Int,
});

/** The tags an LRCLIB lookup asks with. */
export interface LyricsQuery extends Schema.Schema.Type<typeof LyricsQuery> {}

/**
 * What one LRCLIB try learned, as `music/lyricLookups:settle` takes it: LRCLIB's answer; that the
 * record it sent could not be read; or that LRCLIB was unavailable, with how long the server holds
 * every request, which pauses every lookup in the core for as long.
 */
export const LyricsTry = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("answered"), answer: LrclibAnswer }),
  Schema.Struct({ outcome: Schema.Literal("failed"), error: Schema.String }),
  Schema.Struct({
    outcome: Schema.Literal("unavailable"),
    error: Schema.String,
    pauseMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24 * 60 * 60 * 1000 })),
  }),
]);

/** What one LRCLIB try learned. */
export type LyricsTry = typeof LyricsTry.Type;

/**
 * What one remote artist artwork try learned, as `music/artistArtworkLookups:settle` takes it. A
 * try that ended on a provider's trouble still brings the image it got for the other slot.
 */
export const ArtistArtworkTry = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("answered"), found: ArtistArtworkFound }),
  Schema.Struct({
    outcome: Schema.Literal("failed"),
    error: Schema.String,
    found: ArtistArtworkFound,
  }),
  Schema.Struct({
    outcome: Schema.Literal("unavailable"),
    found: ArtistArtworkFound,
    error: Schema.String,
    pauseMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24 * 60 * 60 * 1000 })),
  }),
]);

/** What one remote artist artwork try learned. */
export type ArtistArtworkTry = typeof ArtistArtworkTry.Type;

const SegmentInput = Schema.Struct({
  fileId: MediaFileId,
  sizeBytes: Bytes,
  modifiedAtMs: EpochMillis,
  durationMs: Schema.Finite,
  episode: Schema.Boolean,
  seasonKey: Schema.optionalKey(Schema.String),
  seed: Schema.Boolean,
  stingerHint: Schema.optionalKey(Schema.Boolean),
  segments: Schema.Array(MediaSegment),
  revision: Schema.String,
});

/** One file revision and its markers for local segment analysis. */
export type SegmentInput = typeof SegmentInput.Type;

/** The job kinds the server claims. The core's `probe.*` kinds run only in its stack suite. */
export const CoreJobKind = Schema.Literals([
  "movies.scan",
  "music.scan",
  "movies.metadata",
  "movies.person",
  "movies.trickplay",
  "movies.segments",
  "movies.import.jellyfin",
  "movies.import.plex",
  "music.lyrics",
  "music.artistArtwork",
  "photos.scan",
  "photos.ingest",
  "photos.video",
  "photos.sweep",
  "server.backup",
]);

/** A job kind the server claims. */
export type CoreJobKind = typeof CoreJobKind.Type;

/** A claimed job's payload, tagged by its kind. */
export const CoreJobPayload = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("movies.scan"),
    libraryId: LibraryId,
    /** A full scan reads every file again; absent means incremental. */
    mode: Schema.optionalKey(Schema.Literal("full")),
  }),
  Schema.Struct({
    kind: Schema.Literal("music.scan"),
    libraryId: LibraryId,
    mode: Schema.optionalKey(Schema.Literal("full")),
  }),
  Schema.Struct({
    kind: Schema.Literal("movies.metadata"),
    titleId: TitleId,
    match: Schema.NullOr(
      Schema.Struct({ provider: Schema.Literal("tmdb"), providerId: Schema.String }),
    ),
    revision: Schema.Finite,
    generation: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal("movies.person"),
    personId: PersonId,
    revision: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal("movies.segments"),
    fileId: MediaFileId,
    revision: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("movies.trickplay"),
    fileId: MediaFileId,
    /** The contents the thumbnails are for: `size:mtime`. */
    revision: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("movies.import.jellyfin"),
    source: Schema.Literal("jellyfin"),
    serverId: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("movies.import.plex"),
    source: Schema.Literal("plex"),
    serverId: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("music.lyrics"),
    trackId: TrackId,
    /** SHA-256 of the track's lookup key when the lookup was asked for. */
    revision: Schema.String,
    /** The tags LRCLIB is asked with. */
    query: LyricsQuery,
  }),
  Schema.Struct({
    kind: Schema.Literal("music.artistArtwork"),
    artistId: ArtistId,
    /** SHA-256 of the artist's lookup key when the lookup was asked for. */
    revision: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("photos.scan"),
    libraryId: LibraryId,
    mode: Schema.optionalKey(Schema.Literal("full")),
  }),
  Schema.Struct({
    kind: Schema.Literal("photos.ingest"),
    /** Names this job on the photos it reads, and starts the version it gives them. */
    batch: Schema.String,
    photoIds: Schema.Array(PhotoId),
    /** The library that holds them; null for a vault. */
    libraryId: Schema.NullOr(LibraryId),
  }),
  Schema.Struct({
    kind: Schema.Literal("photos.video"),
    photoId: PhotoId,
    /** The version of the photo the copy is made for. */
    version: Schema.String,
    libraryId: Schema.NullOr(LibraryId),
  }),
  Schema.Struct({ kind: Schema.Literal("photos.sweep") }),
  Schema.Struct({ kind: Schema.Literal("server.backup"), trigger: BackupTrigger }),
]);

/** A claimed job's payload. */
export type CoreJobPayload = typeof CoreJobPayload.Type;

/** How far a job got, in the mode its kind uses. */
export const JobWork = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("reported"),
    done: Schema.Finite,
    total: Schema.NullOr(Schema.Finite),
  }),
  Schema.Struct({
    mode: Schema.Literal("items"),
    done: Schema.Finite,
    appended: Schema.Finite,
    sealed: Schema.Boolean,
  }),
]);

const Canceled = Schema.Struct({ outcome: Schema.Literal("canceled") });

const Lost = Schema.Struct({ outcome: Schema.Literal("lost") });

const Cursor = Schema.NullOr(Schema.String);

/** The longest lease the server asks for, and the shortest. */
const LeaseMs = Schema.Int.check(Schema.isBetween({ minimum: 5_000, maximum: 600_000 }));

/** Whether a personal ticket's session holds, for the server's watch on it (ADR 0011). */
export const SessionStatus = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("live"),
    endsAt: EpochMillis,
    /** A share link's guest holds the session; its streams rank last (ADR 0014). */
    guest: Schema.Boolean,
  }),
  Schema.Struct({ state: Schema.Literal("ended") }),
]);

/** Whether a personal ticket's session holds. */
export type SessionStatus = typeof SessionStatus.Type;

/** A folder's identity, read by the scanner before it writes (ADR 0024). */
export const FolderClaim = Schema.Struct({
  folder: Schema.String,
  /** `<dev>:<ino>` of the folder's real path and of every folder above it, the folder first. */
  chain: Schema.Array(Schema.String),
  /**
   * The folder's device (`<major>:<minor>`) and its path within that device's file system, from
   * the mount table, so a bind mount of a child still lies inside its folder; null without one.
   */
  source: Schema.NullOr(Schema.Struct({ device: Schema.String, path: Schema.String })),
});

/** A folder's identity chain. */
export interface FolderClaim extends Schema.Schema.Type<typeof FolderClaim> {}

/** The page of a title's episodes a metadata job looks up, with the title's names and ids. */
export const MetadataTargetPage = Schema.Struct({
  titleId: TitleId,
  libraryId: LibraryId,
  kind: TitleKind,
  name: Schema.String,
  year: Schema.NullOr(Schema.Int),
  externalIds: ExternalIds,
  artwork: Artwork,
  episodes: Schema.Array(
    Schema.Struct({ episodeId: EpisodeId, seasonNumber: Schema.Int, episodeNumber: Schema.Int }),
  ),
  continueCursor: Schema.String,
  isDone: Schema.Boolean,
});

/** A page of a metadata job's target. */
export interface MetadataTargetPage extends Schema.Schema.Type<typeof MetadataTargetPage> {}

const CreditedPerson = Schema.Struct({
  personId: PersonId,
  tmdbId: Schema.NullOr(Schema.String),
  needsDetails: Schema.Boolean,
});

/** The ffmpeg build the media service transcodes with. */
const TranscodingBuild = Schema.Struct({
  /**
   * ffmpeg's version as its version line gives it, such as `9.0.2` or `7.1.3-0+deb13u1`; null
   * when that line has none, or one past 64 characters.
   */
  version: Schema.NullOr(Schema.String),
  /** The kernel release the evidence was gathered on, such as `6.18.63`. */
  kernel: Schema.String,
  /** When the service read the build's listings. */
  checkedAt: EpochMillis,
});

/** A GPU device the media service found, as one GPU API sees it. */
const TranscodingDevice = Schema.Struct({
  /** The GPU API, such as `qsv`, `vaapi` or `nvenc`. A string, so a later backend changes no contract. */
  domain: Schema.String,
  /** The DRM render node name or CUDA ordinal, such as `renderD128` or `cuda:0`. */
  node: Schema.String,
  /** The product name when available from the driver. */
  model: Schema.optionalKey(Schema.String),
  /** The PCI address of the CUDA device when available. */
  bus: Schema.optionalKey(Schema.String),
  /** Whether ffmpeg opened it. */
  opened: Schema.Boolean,
  /** PCI vendor, device, and revision, such as `8086:56a5 rev 05`. */
  pci: Schema.NullOr(Schema.String),
  /** The kernel driver bound to it, such as `i915`. */
  kernelDriver: Schema.NullOr(Schema.String),
  /**
   * The userspace driver ffmpeg loaded, by name and version alone as the driver names itself, such
   * as `Intel iHD driver for Intel(R) Gen Graphics 25.2.6`; null when ffmpeg named none in that
   * form, or one past 64 characters.
   */
  userDriver: Schema.NullOr(Schema.String),
  /** When the service identified it. */
  checkedAt: EpochMillis,
});

/** What a transcoding capability is known to be: never planned until verified. */
const CapabilityStatus = Schema.Literals(["unknown", "verified", "unsupported"]);

/**
 * What a capability's latest evidence showed, as a code, so no report carries text from ffmpeg's
 * log; the readable line goes to the server's log, which admins can read.
 *
 * - `listed` and `not-listed`: the build's listings show the component it needs, or lack it.
 * - `passed`: a probe's frames came out.
 * - `refused`: ffmpeg refused the probe, exiting with an error it wrote.
 * - `crashed`: a signal such as SIGSEGV killed ffmpeg as the probe ran.
 * - `inconclusive`: the probe proved nothing, as when it timed out, was stopped, or its device
 *   would not open.
 * - `vulkan-missing`: a chain on Vulkan was refused because ffmpeg opened no Vulkan device, or its
 *   device check failed or timed out before naming one.
 * - `vulkan-not-gpu`: a chain on Vulkan was refused because the device ffmpeg opened is not a
 *   GPU's: a software one such as llvmpipe, a virtual one, or one of unknown type.
 * - `clip-not-made` and `clip-short`: the probe did not run, its generated clip not made, or made
 *   and decoded short of its pictures, so dropped; the key stays unknown until a later probe.
 */
export const EvidenceReason = Schema.Literals([
  "listed",
  "not-listed",
  "passed",
  "refused",
  "crashed",
  "inconclusive",
  "vulkan-missing",
  "vulkan-not-gpu",
  "clip-not-made",
  "clip-short",
]);

/** What a capability's latest evidence showed. */
export type EvidenceReason = typeof EvidenceReason.Type;

/**
 * One thing a transcoding stage may be asked to do on this server, and the evidence about it:
 * `decode.qsv:hevc/yuv420p10le` or `scale.vaapi:10>8`.
 */
const TranscodingCapability = Schema.Struct({
  key: Schema.String,
  /** Where the stage runs, such as `cpu`, `qsv`, `vaapi`, or `nvenc`. */
  domain: Schema.String,
  status: CapabilityStatus,
  /**
   * Where the latest evidence came from: the build's listings (`listing`) or a probe on a
   * generated clip (`probe`); null with none.
   */
  source: Schema.NullOr(Schema.Literals(["listing", "probe"])),
  /** When the latest evidence was gathered; null with none. */
  checkedAt: Schema.NullOr(EpochMillis),
  /** What the latest evidence showed; null with none. */
  reason: Schema.NullOr(EvidenceReason),
  /**
   * When its quarantine after a reproduced failure ends: a time, `restart` for not before the
   * server restarts, or null when it is not quarantined.
   */
  quarantineEndsAt: Schema.Union([EpochMillis, Schema.Literal("restart"), Schema.Null]),
});

/**
 * What the media service knows about transcoding on its machine: the ffmpeg build, the GPU
 * devices, and the evidence for each capability, as codes and identities without paths beyond a
 * render node's name.
 */
export const TranscodingReport = Schema.Struct({
  build: Schema.NullOr(TranscodingBuild),
  devices: Schema.Array(TranscodingDevice),
  capabilities: Schema.Array(TranscodingCapability),
});

/** What the media service knows about transcoding on its machine. */
export interface TranscodingReport extends Schema.Schema.Type<typeof TranscodingReport> {}

/** What the server reports about itself for admins' server status. */
export const ServerReport = Schema.Struct({
  version: Schema.String,
  activeStreams: Schema.Int,
  runsAwaitingExit: Schema.Int,
  startedAt: EpochMillis,
  transcoding: TranscodingReport,
});

/** What the server reports about itself. */
export interface ServerReport extends Schema.Schema.Type<typeof ServerReport> {}

/**
 * What the server last learned about Lar's releases, in one row only it writes: its release and
 * install when it wrote the row, whether its settings allow the check (`LAR_UPDATE_CHECK`), the
 * newer release GitHub named, when GitHub last answered, and when the server asks next.
 */
export const UpdateCheck = Schema.Struct({
  release: Schema.String,
  install: Install,
  allowed: Schema.Boolean,
  /** GitHub's latest release while it is newer than `release`; null otherwise. */
  available: Schema.NullOr(Schema.String),
  /** When GitHub last named its latest release, or said it has none; null before it first did. */
  checkedAt: Schema.NullOr(EpochMillis),
  nextAt: EpochMillis,
});

/** What the server last learned about Lar's releases. */
export interface UpdateCheck extends Schema.Schema.Type<typeof UpdateCheck> {}

/** The admins' switch for the update check, on until one turns it off, and the server's row. */
export const UpdateCheckState = Schema.Struct({
  enabled: Schema.Boolean,
  row: Schema.NullOr(UpdateCheck),
});

/** The admins' switch for the update check and the server's row. */
export interface UpdateCheckState extends Schema.Schema.Type<typeof UpdateCheckState> {}

/** A page of an import's reads, from `cursor`. */
const ImportPage = <Rows extends Schema.Struct.Fields>(rows: Rows) =>
  Schema.Struct({ ...rows, continueCursor: Schema.String, isDone: Schema.Boolean });

/** What a write of an import answers: how many items it got through, and its checkpoint now. */
const ImportWrote = LeaseAnswer(
  Schema.Struct({ done: Schema.Int, at: ImportCheckpoint, imported: ImportedCounts }),
);

/** The core's server functions by name. */
export const serverFunctions = {
  jobsWaiting: serverQuery({
    name: "core.jobs.waiting",
    path: "core/jobs/worker:waiting",
    args: Schema.Struct({ kinds: Schema.Array(CoreJobKind) }),
    result: Schema.Array(
      Schema.Struct({ kind: CoreJobKind, free: Schema.Finite, ready: Schema.Boolean }),
    ),
  }),
  jobsClaim: serverMutation({
    name: "core.jobs.claim",
    path: "core/jobs/worker:claim",
    args: Schema.Struct({
      kinds: Schema.Array(CoreJobKind),
      workerId: Schema.String,
      leaseMs: LeaseMs,
    }),
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("claimed"),
        lease: Lease,
        leaseExpiresAt: EpochMillis,
        payload: CoreJobPayload,
        work: JobWork,
      }),
      Schema.Struct({ outcome: Schema.Literal("idle") }),
    ]),
  }),
  jobsReport: serverMutation({
    name: "core.jobs.report",
    path: "core/jobs/worker:report",
    args: Schema.Struct({
      lease: Lease,
      leaseMs: LeaseMs,
      message: Schema.optionalKey(Schema.String),
      progress: Schema.optionalKey(
        Schema.Struct({ done: Schema.Finite, total: Schema.NullOr(Schema.Finite) }),
      ),
    }),
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("held"),
        leaseExpiresAt: EpochMillis,
        work: JobWork,
      }),
      Schema.Struct({ outcome: Schema.Literal("outOfOrder"), appended: Schema.Finite }),
      Canceled,
      Lost,
    ]),
  }),
  jobsFinish: serverMutation({
    name: "core.jobs.finish",
    path: "core/jobs/worker:finish",
    args: Schema.Struct({
      lease: Lease,
      end: Schema.Union([
        Schema.Struct({
          outcome: Schema.Literal("succeeded"),
          message: Schema.optionalKey(Schema.String),
        }),
        Schema.Struct({
          outcome: Schema.Literal("failed"),
          error: Schema.String,
          retry: Schema.Boolean,
        }),
      ]),
    }),
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("settled"),
        status: Schema.Literals(["succeeded", "failed", "queued"]),
      }),
      Schema.Struct({ outcome: Schema.Literal("unfinished"), work: JobWork }),
      Canceled,
      Lost,
    ]),
  }),
  scanDomains: serverQuery({
    name: "core.scans.domains",
    path: "core/scans:domains",
    args: Schema.Struct({}),
    result: Schema.Array(Schema.Struct({ kind: ContentDomain, hasLibraries: Schema.Boolean })),
  }),
  scanTarget: serverMutation({
    name: "core.scans.target",
    path: "core/scans:target",
    args: Schema.Struct({ lease: Lease, kind: ContentDomain }),
    result: LeaseAnswer(
      Schema.Struct({ libraryId: LibraryId, folders: Schema.Array(Schema.String) }),
    ),
  }),
  claimFolders: serverMutation({
    name: "core.scans.claimFolders",
    path: "core/scans:claimFolders",
    args: Schema.Struct({
      lease: Lease,
      kind: ContentDomain,
      bootId: Schema.NullOr(Schema.String),
      folders: Schema.Array(FolderClaim),
    }),
    result: LeaseAnswer(
      Schema.Union([
        Schema.Struct({ claimed: Schema.Literal(true) }),
        Schema.Struct({
          claimed: Schema.Literal(false),
          folder: Schema.String,
          /** Whether the core rescans this library on its own once the owner lets go. */
          rescans: Schema.Boolean,
        }),
      ]),
    ),
  }),
  /** Queues a rescan of each library whose folder holds, is, or lies inside a changed path. */
  scanChanged: serverMutation({
    name: "core.scans.changed",
    path: "core/scans:changed",
    args: Schema.Struct({ path: Schema.String }),
    result: Schema.Struct({ queued: Schema.Int }),
  }),
  /**
   * A page of the libraries of every kind with their folders as recorded, for the server to watch
   * each folder at the path its library names.
   */
  scanWatched: serverQuery({
    name: "core.scans.watched",
    path: "core/scans:watched",
    args: Schema.Struct({
      paginationOpts: Schema.Struct({ numItems: Schema.Int, cursor: Schema.NullOr(Schema.String) }),
    }),
    result: Schema.Struct({
      page: Schema.Array(
        Schema.Struct({ libraryId: LibraryId, folders: Schema.Array(Schema.String) }),
      ),
      continueCursor: Schema.String,
      isDone: Schema.Boolean,
    }),
  }),
  moviesKnown: serverMutation({
    name: "movies.scanner.known",
    path: "movies/scanner:known",
    args: Schema.Struct({ lease: Lease, cursor: Cursor }),
    result: LeaseAnswer(
      Schema.Struct({
        files: Schema.Array(IndexedFile),
        continueCursor: Schema.String,
        isDone: Schema.Boolean,
      }),
    ),
  }),
  moviesUpsert: serverMutation({
    name: "movies.scanner.upsert",
    path: "movies/scanner:upsert",
    args: Schema.Struct({ lease: Lease, items: Schema.Array(ScannedItem) }),
    result: LeaseAnswer(Schema.Struct({ files: Schema.Array(UpsertedFile), done: Schema.Int })),
  }),
  moviesExtras: serverMutation({
    name: "movies.scanner.extras",
    path: "movies/scanner:extras",
    args: Schema.Struct({ lease: Lease, items: Schema.Array(ScannedExtra) }),
    result: LeaseAnswer(Schema.Struct({ done: Schema.Int })),
  }),
  moviesMissing: serverMutation({
    name: "movies.scanner.missing",
    path: "movies/scanner:missing",
    args: Schema.Struct({ lease: Lease, paths: Schema.Array(Schema.String) }),
    result: LeaseAnswer(Schema.Struct({ marked: Schema.Int, done: Schema.Int })),
  }),
  moviesReprobed: serverMutation({
    name: "movies.scanner.reprobed",
    path: "movies/scanner:reprobed",
    args: Schema.Struct({ lease: Lease, files: Schema.Array(ReprobedFile) }),
    result: LeaseAnswer(
      Schema.Struct({
        written: Schema.Int,
        done: Schema.Int,
        /** Paths whose probe could not fit beside the rest of their file, which keep the old. */
        unfit: Schema.Array(Schema.String),
      }),
    ),
  }),
  musicKnown: serverMutation({
    name: "music.scanner.known",
    path: "music/scanner:known",
    args: Schema.Struct({
      lease: Lease,
      cursor: Cursor,
      /** Whether to read each track's album for `albumArtist` and `albumArtists`. */
      credits: Schema.Boolean,
      /** The page holds paths from `from` up to, not including, `to`, in code point order. */
      from: Schema.optionalKey(Schema.String),
      to: Schema.optionalKey(Schema.String),
    }),
    result: LeaseAnswer(
      Schema.Struct({
        files: Schema.Array(KnownTrack),
        continueCursor: Schema.String,
        isDone: Schema.Boolean,
      }),
    ),
  }),
  musicUpsert: serverMutation({
    name: "music.scanner.upsert",
    path: "music/scanner:upsert",
    args: Schema.Struct({ lease: Lease, tracks: Schema.Array(ScannedTrack) }),
    result: LeaseAnswer(Schema.Struct({ done: Schema.Int, released: Schema.Array(Schema.String) })),
  }),
  musicMove: serverMutation({
    name: "music.scanner.move",
    path: "music/scanner:move",
    args: Schema.Struct({
      lease: Lease,
      moves: Schema.Array(Schema.Struct({ from: Schema.String, track: ScannedTrack })),
    }),
    result: LeaseAnswer(
      Schema.Struct({
        done: Schema.Int,
        moved: Schema.Int,
        released: Schema.Array(Schema.String),
      }),
    ),
  }),
  musicMissing: serverMutation({
    name: "music.scanner.missing",
    path: "music/scanner:missing",
    args: Schema.Struct({ lease: Lease, paths: Schema.Array(Schema.String) }),
    result: LeaseAnswer(
      Schema.Struct({
        done: Schema.Int,
        marked: Schema.Int,
        released: Schema.Array(Schema.String),
      }),
    ),
  }),
  musicLyrics: serverMutation({
    name: "music.scanner.lyrics",
    path: "music/scanner:lyrics",
    args: Schema.Struct({ lease: Lease, tracks: Schema.Array(ScannedLyrics) }),
    result: LeaseAnswer(Schema.Struct({ done: Schema.Int, saved: Schema.Int })),
  }),
  musicArtInUse: serverQuery({
    name: "music.art.inUse",
    path: "music/art:inUse",
    args: Schema.Struct({ hashes: Schema.Array(Schema.String) }),
    result: Schema.Struct({ inUse: Schema.Array(Schema.String) }),
  }),
  musicArtHashes: serverQuery({
    name: "music.art.hashes",
    path: "music/art:hashes",
    args: Schema.Struct({
      table: Schema.Literals(["tracks", "albums", "artists", "artistArtwork"]),
      cursor: Cursor,
    }),
    result: Schema.Struct({
      hashes: Schema.Array(Schema.String),
      cursor: Schema.String,
      done: Schema.Boolean,
    }),
  }),
  musicScannerKnownArtistSidecars: serverMutation({
    name: "music.scanner.knownArtistSidecars",
    path: "music/scanner:knownArtistSidecars",
    args: Schema.Struct({ lease: Lease, cursor: Cursor }),
    result: LeaseAnswer(
      Schema.Struct({
        sidecars: Schema.Array(KnownArtistSidecar),
        continueCursor: Schema.String,
        isDone: Schema.Boolean,
      }),
    ),
  }),
  musicScannerArtistSidecars: serverMutation({
    name: "music.scanner.artistSidecars",
    path: "music/scanner:artistSidecars",
    args: Schema.Struct({ lease: Lease, updates: Schema.Array(ArtistSidecarSync) }),
    result: LeaseAnswer(Schema.Struct({ done: Schema.Int, released: Schema.Array(Schema.String) })),
  }),
  musicLyricsProceed: serverMutation({
    name: "music.lyricLookups.proceed",
    path: "music/lyricLookups:proceed",
    args: Schema.Struct({ lease: Lease }),
    result: LeaseAnswer(Schema.Struct({ next: Schema.Literals(["ask", "off", "stale"]) })),
  }),
  musicLyricsSettle: serverMutation({
    name: "music.lyricLookups.settle",
    path: "music/lyricLookups:settle",
    args: Schema.Struct({ lease: Lease, result: LyricsTry }),
    result: LeaseAnswer(
      Schema.Struct({
        saved: Schema.Literals(["found", "instrumental", "miss", "stale", "retrying"]),
      }),
    ),
  }),
  musicArtistArtworkProceed: serverMutation({
    name: "music.artistArtworkLookups.proceed",
    path: "music/artistArtworkLookups:proceed",
    args: Schema.Struct({ lease: Lease }),
    result: LeaseAnswer(
      Schema.Union([
        Schema.Struct({ next: Schema.Literal("ask"), target: ArtistArtworkTarget }),
        Schema.Struct({ next: Schema.Literals(["off", "stale", "satisfied"]) }),
      ]),
    ),
  }),
  musicArtistArtworkSettle: serverMutation({
    name: "music.artistArtworkLookups.settle",
    path: "music/artistArtworkLookups:settle",
    args: Schema.Struct({ lease: Lease, result: ArtistArtworkTry }),
    result: LeaseAnswer(
      Schema.Struct({
        saved: Schema.Literals(["found", "partial", "miss", "stale", "retrying", "unavailable"]),
        released: Schema.Array(Schema.String),
      }),
    ),
  }),
  musicArtistCanManage: serverQuery({
    name: "music.artistArtwork.canManage",
    path: "music/artistArtwork:canManage",
    args: Schema.Struct({ userId: UserId, artistId: ArtistId }),
    result: Schema.Struct({ allowed: Schema.Boolean }),
  }),
  musicArtistSetOverride: serverMutation({
    name: "music.artistArtwork.setOverride",
    path: "music/artistArtwork:setOverride",
    args: Schema.Struct({ artistId: ArtistId, slot: ArtistArtworkSlot, hash: Schema.String }),
    result: Schema.Struct({ released: Schema.Array(Schema.String) }),
  }),
  photosKnown: serverMutation({
    name: "photos.scanner.known",
    path: "photos/scanner:known",
    args: Schema.Struct({
      lease: Lease,
      cursor: Cursor,
      /** The page holds paths from `from` up to, not including, `to`, in code point order. */
      from: Schema.optionalKey(Schema.String),
      to: Schema.optionalKey(Schema.String),
    }),
    result: LeaseAnswer(
      Schema.Struct({
        files: Schema.Array(KnownPhoto),
        continueCursor: Schema.String,
        isDone: Schema.Boolean,
      }),
    ),
  }),
  photosUpsert: serverMutation({
    name: "photos.scanner.upsert",
    path: "photos/scanner:upsert",
    args: Schema.Struct({
      lease: Lease,
      files: Schema.Array(ScannedPhoto),
      /** Whether to read files again that are as the core knows them. */
      reread: Schema.Boolean,
    }),
    result: LeaseAnswer(Schema.Struct({ added: Schema.Int, reading: Schema.Int })),
  }),
  photosMissing: serverMutation({
    name: "photos.scanner.missing",
    path: "photos/scanner:missing",
    args: Schema.Struct({ lease: Lease, paths: Schema.Array(Schema.String) }),
    result: LeaseAnswer(Schema.Struct({ marked: Schema.Int })),
  }),
  photosToRead: serverMutation({
    name: "photos.ingest.target",
    path: "photos/ingest:target",
    args: Schema.Struct({ lease: Lease }),
    result: LeaseAnswer(
      Schema.Struct({
        photos: Schema.Array(PhotoToRead),
        /**
         * The versions of each photo of the job there is that people may be looking at, whether it
         * still waits for the job or not. No photo names any other.
         */
        named: Schema.Array(
          Schema.Struct({ photoId: PhotoId, versions: Schema.Array(Schema.String) }),
        ),
        /** Photos of the job deleted since, whose folders may be left on disk with no one to delete them. */
        gone: Schema.Array(PhotoId),
      }),
    ),
  }),
  photosCommit: serverMutation({
    name: "photos.ingest.commit",
    path: "photos/ingest:commit",
    args: Schema.Struct({ lease: Lease, photoId: PhotoId, reading: PhotoReading }),
    /** Whether the photo took the reading: not when it changed or was deleted meanwhile. */
    result: LeaseAnswer(Schema.Struct({ taken: Schema.Boolean })),
  }),
  /** Puts a photo job back with no strike, and pauses its kind: the server cannot do it now. */
  photosHold: serverMutation({
    name: "photos.ingest.hold",
    path: "photos/ingest:hold",
    args: Schema.Struct({ lease: Lease, pauseMs: Schema.Int }),
    result: LeaseAnswer(Schema.Null),
  }),
  photosVideoTarget: serverMutation({
    name: "photos.video.target",
    path: "photos/video:target",
    args: Schema.Struct({ lease: Lease }),
    /** Null when the photo was deleted or read again since. */
    result: LeaseAnswer(Schema.NullOr(PhotoToRead)),
  }),
  /**
   * Ends a copy's job. The core tries one that `failed` again a few times. The library's next scan
   * settles one whose original changed or went away (`left`), or that Lar has no permission to read
   * (`denied`), and one there is `no-room` for is tried again within the hour; none uses up a try.
   */
  photosVideoSettle: serverMutation({
    name: "photos.video.settle",
    path: "photos/video:settle",
    args: Schema.Struct({
      lease: Lease,
      copy: Schema.Literals(["made", "failed", "denied", "left", "no-room"]),
    }),
    result: LeaseAnswer(Schema.Null),
  }),
  photosGarbage: serverMutation({
    name: "photos.garbage.due",
    path: "photos/garbage:due",
    args: Schema.Struct({ lease: Lease, cursor: Cursor }),
    result: LeaseAnswer(
      Schema.Struct({
        /** Paths inside `PHOTOS_DIR` that nothing names any more. */
        unused: Schema.Array(Schema.Struct({ id: PhotoGarbageId, path: Schema.String })),
        continueCursor: Schema.String,
        isDone: Schema.Boolean,
      }),
    ),
  }),
  photosGarbageRemoved: serverMutation({
    name: "photos.garbage.removed",
    path: "photos/garbage:removed",
    args: Schema.Struct({ lease: Lease, ids: Schema.Array(PhotoGarbageId) }),
    result: LeaseAnswer(Schema.Null),
  }),
  /** Which photo files a person may load now, in the order asked; null for each they may not. */
  photosVisible: serverQuery({
    name: "photos.images.visible",
    path: "photos/images:visible",
    args: Schema.Struct({
      userId: Schema.String,
      sessionId: Schema.String,
      files: Schema.Array(
        Schema.Struct({
          photoId: Schema.String,
          version: Schema.String,
          rendition: Schema.Literals(photoRenditions),
          albumId: Schema.NullOr(Schema.String),
        }),
      ),
    }),
    result: Schema.Array(Schema.NullOr(VisiblePhoto)),
  }),
  /** The mark of the photos folder the server uses (`DISK_MARK`); null before it first used one. */
  photosDisk: serverQuery({
    name: "photos.disk.current",
    path: "photos/disk:current",
    args: Schema.Struct({}),
    result: Schema.NullOr(Schema.String),
  }),
  /** Keeps the mark of the photos folder unless one is kept, and answers the kept one. */
  photosDiskKeep: serverMutation({
    name: "photos.disk.keep",
    path: "photos/disk:keep",
    args: Schema.Struct({ diskId: Schema.String }),
    result: Schema.String,
  }),
  photosUploadStart: serverMutation({
    name: "photos.uploads.start",
    path: "photos/uploads:start",
    args: Schema.Struct({
      userId: UserId,
      name: Schema.String,
      bytes: Bytes,
      sha256: Schema.NullOr(Schema.String),
      modifiedAt: EpochMillis,
      /** What the server found of the original of a `check`. */
      checked: Schema.NullOr(CheckedOriginal),
      /** What the disk has beyond what is left free; below 0 when it is past full. */
      free: Schema.Finite,
      /** The files of uploads that are not whole, with their bytes. */
      parts: Schema.Array(Schema.Struct({ uploadId: Schema.String, bytes: Bytes })),
    }),
    result: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("check"),
        match: OriginalFile,
        photoId: PhotoId,
        /** Whether a photo with a whole original stays as it is, so there is nothing more to ask. */
        settled: Schema.Boolean,
      }),
      Schema.Struct({
        kind: Schema.Literal("have"),
        photoId: PhotoId,
        restored: Schema.Boolean,
      }),
      Schema.Struct({ kind: Schema.Literal("send"), upload: UploadFile }),
      Schema.Struct({ kind: Schema.Literal("full") }),
    ]),
  }),
  photosUploadOpen: serverMutation({
    name: "photos.uploads.open",
    path: "photos/uploads:open",
    args: Schema.Struct({ userId: UserId, uploadId: Schema.String }),
    result: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("open"),
        upload: UploadFile,
        /** The original the vault has of the hash the client gave. */
        match: Schema.NullOr(OriginalFile),
      }),
      Schema.Struct({
        ...UploadDone.fields,
        /** The file's size. */
        bytes: Bytes,
      }),
    ]),
  }),
  photosUploadCommit: serverMutation({
    name: "photos.uploads.commit",
    path: "photos/uploads:commit",
    args: Schema.Struct({
      userId: UserId,
      uploadId: Schema.String,
      sha256: Schema.String,
      checked: Schema.NullOr(CheckedOriginal),
    }),
    result: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("check"), match: Schema.NullOr(OriginalFile) }),
      UploadDone,
    ]),
  }),
  photosUploadCancel: serverMutation({
    name: "photos.uploads.cancel",
    path: "photos/uploads:cancel",
    args: Schema.Struct({ userId: UserId, uploadId: Schema.String }),
    result: UploadCancel,
  }),
  /** Unfinished uploads that expired by `before`, each with whose it is. */
  photosUploadsDue: serverMutation({
    name: "photos.uploads.due",
    path: "photos/uploads:due",
    args: Schema.Struct({ lease: Lease, before: EpochMillis, cursor: Cursor }),
    result: LeaseAnswer(
      Schema.Struct({
        uploads: Schema.Array(Schema.Struct({ userId: UserId, upload: UploadFile })),
        continueCursor: Schema.String,
        isDone: Schema.Boolean,
      }),
    ),
  }),
  photosUploadDrop: serverMutation({
    name: "photos.uploads.drop",
    path: "photos/uploads:drop",
    args: Schema.Struct({ lease: Lease, uploadId: Schema.String }),
    result: LeaseAnswer(Schema.Null),
  }),
  resolveTrack: serverQuery({
    name: "music.tracks.resolve",
    path: "music/tracks:resolve",
    args: Schema.Struct({ trackId: Schema.String }),
    result: Schema.NullOr(ResolvedTrack),
  }),
  metadataTarget: serverQuery({
    name: "movies.metadata.target",
    path: "movies/metadata:metadataTarget",
    args: Schema.Struct({ titleId: TitleId, cursor: Cursor }),
    result: MetadataTargetPage,
  }),
  applyMetadata: serverMutation({
    name: "movies.metadata.apply",
    path: "movies/metadata:applyMetadata",
    args: Schema.Struct({
      lease: Lease,
      titleId: TitleId,
      title: ScannedTitle,
      episodes: Schema.Array(ScannedEpisode),
    }),
    result: LeaseAnswer(Schema.Struct({ done: Schema.Int, applied: Schema.Boolean })),
  }),
  applyCredits: serverMutation({
    name: "movies.metadata.applyCredits",
    path: "movies/metadata:applyCredits",
    args: Schema.Struct({
      lease: Lease,
      titleId: TitleId,
      episodeId: Schema.NullOr(EpisodeId),
      credits: Schema.Array(ScannedCredit),
      hash: Schema.String,
    }),
    result: LeaseAnswer(
      Schema.Struct({ written: Schema.Boolean, people: Schema.Array(CreditedPerson) }),
    ),
  }),
  applyCollection: serverMutation({
    name: "movies.metadata.applyCollection",
    path: "movies/metadata:applyCollection",
    args: Schema.Struct({
      lease: Lease,
      titleId: TitleId,
      collection: Schema.NullOr(ScannedCollection),
      hash: Schema.String,
    }),
    result: LeaseAnswer(Schema.Null),
  }),
  personTarget: serverQuery({
    name: "movies.people.target",
    path: "movies/people:personTarget",
    args: Schema.Struct({ personId: PersonId }),
    result: Schema.Struct({ personId: PersonId, name: Schema.String, externalIds: ExternalIds }),
  }),
  applyPerson: serverMutation({
    name: "movies.people.apply",
    path: "movies/people:applyPerson",
    args: Schema.Struct({ lease: Lease, personId: PersonId, details: ScannedPersonDetails }),
    result: LeaseAnswer(Schema.Null),
  }),
  segmentInputs: serverMutation({
    name: "movies.segments.inputs",
    path: "movies/segmentJobs:segmentInputs",
    args: Schema.Struct({ lease: Lease }),
    result: LeaseAnswer(
      Schema.NullOr(
        Schema.Struct({
          target: SegmentInput,
          peers: Schema.Array(SegmentInput),
        }),
      ),
    ),
  }),
  recordSegments: serverMutation({
    name: "movies.segments.record",
    path: "movies/segmentJobs:recordSegments",
    args: Schema.Struct({
      lease: Lease,
      segments: Schema.Array(MediaSegment),
      peers: Schema.Array(
        Schema.Struct({
          fileId: MediaFileId,
          revision: Schema.String,
          segments: Schema.NullOr(Schema.Array(MediaSegment)),
        }),
      ),
    }),
    result: LeaseAnswer(Schema.Literals(["saved", "stale", "retry"])),
  }),
  liveFingerprints: serverQuery({
    name: "movies.segments.liveFingerprints",
    path: "movies/segmentJobs:liveFingerprints",
    args: Schema.Struct({
      entries: Schema.Array(
        Schema.Struct({
          fileId: Schema.String,
          sizeBytes: Schema.Finite,
          modifiedAtMs: Schema.Finite,
        }),
      ),
    }),
    result: Schema.Array(Schema.String),
  }),
  recordTrickplay: serverMutation({
    name: "movies.trickplay.record",
    path: "movies/trickplay:recordTrickplay",
    args: Schema.Struct({
      lease: Lease,
      fileId: MediaFileId,
      sizeBytes: Bytes,
      mtimeMs: EpochMillis,
      manifest: TrickplayManifest,
    }),
    result: LeaseAnswer(Schema.Null),
  }),
  trickplayVersions: serverQuery({
    name: "movies.trickplay.versions",
    path: "movies/trickplay:trickplayVersions",
    args: Schema.Struct({ fileIds: Schema.Array(Schema.String) }),
    result: Schema.Array(
      Schema.Struct({ fileId: Schema.String, version: Schema.NullOr(Schema.String) }),
    ),
  }),
  subtitleTarget: serverQuery({
    name: "movies.files.subtitleTarget",
    path: "movies/files:subtitleTarget",
    args: Schema.Struct({ sessionId: Schema.String, fileId: MediaFileId, edit: Schema.Boolean }),
    result: Schema.Struct({
      titleId: TitleId,
      episodeId: Schema.NullOr(EpisodeId),
      name: Schema.String,
      year: Schema.NullOr(Schema.Int),
      season: Schema.NullOr(Schema.Int),
      episode: Schema.NullOr(Schema.Int),
      tracks: Schema.Array(SavedSubtitle),
    }),
  }),
  changeSubtitle: serverMutation({
    name: "movies.files.changeSubtitle",
    path: "movies/files:changeSubtitle",
    args: Schema.Struct({
      sessionId: Schema.String,
      fileId: MediaFileId,
      titleId: TitleId,
      episodeId: Schema.NullOr(EpisodeId),
      change: Schema.Union([SavedSubtitle, Schema.Struct({ remove: SavedSubtitle.fields.id })]),
    }),
    result: Schema.NullOr(SavedSubtitle),
  }),
  resolveFile: serverQuery({
    name: "movies.files.resolve",
    path: "movies/files:resolveFile",
    args: Schema.Struct({ fileId: Schema.String }),
    result: Schema.NullOr(ResolvedFile),
  }),
  /** A radio ticket's live authority. Only the server learns the upstream URL. */
  radioAccess: serverQuery({
    name: "music.radio.access",
    path: "music/radio:access",
    args: Schema.Struct({
      stationId: Schema.String,
      userId: Schema.String,
      sessionId: Schema.String,
    }),
    result: Schema.Union([
      Schema.Struct({
        state: Schema.Literal("live"),
        url: Schema.String,
        endsAt: Schema.Finite,
        checkedAt: Schema.Finite,
      }),
      Schema.Struct({ state: Schema.Literal("ended") }),
    ]),
  }),
  sessionStatus: serverQuery({
    name: "core.tickets.sessionStatus",
    path: "core/tickets:sessionStatus",
    args: Schema.Struct({ userId: Schema.String, sessionId: Schema.String }),
    result: SessionStatus,
  }),
  recordBackup: serverMutation({
    name: "core.backups.record",
    path: "core/backups:record",
    args: Schema.Struct({
      lease: Lease,
      fileName: Schema.String,
      sizeBytes: Bytes,
      takenAt: EpochMillis,
    }),
    result: LeaseAnswer(Schema.Struct({ backupId: BackupId })),
  }),
  syncBackups: serverMutation({
    name: "core.backups.sync",
    path: "core/backups:sync",
    args: Schema.Struct({
      archives: Schema.Array(BackupArchive),
      cursor: Cursor,
      /** When the server began listing its folder; rows made later stay. */
      listedAt: EpochMillis,
    }),
    result: Schema.Struct({ continueCursor: Schema.String, isDone: Schema.Boolean }),
  }),
  backupFile: serverQuery({
    name: "core.backups.file",
    path: "core/backups:file",
    args: Schema.Struct({ backupId: Schema.String }),
    result: Schema.NullOr(Schema.Struct({ fileName: Schema.String })),
  }),
  reportStatus: serverMutation({
    name: "core.serverStatus.report",
    path: "core/serverStatus:report",
    args: ServerReport,
    result: Schema.Null,
  }),
  updateCheckState: serverQuery({
    name: "core.updateChecks.state",
    path: "core/updateChecks:state",
    args: Schema.Struct({}),
    result: UpdateCheckState,
  }),
  recordUpdateCheck: serverMutation({
    name: "core.updateChecks.record",
    path: "core/updateChecks:record",
    args: UpdateCheck,
    result: Schema.Null,
  }),
  internetAgents: serverQuery({
    name: "core.guests.agents",
    path: "core/guests/access:agents",
    args: Schema.Struct({}),
    result: Schema.Struct({ internet: Schema.Boolean }),
  }),
  oauthRegisterClient: serverMutation({
    name: "core.auth.oauth.registerClient",
    path: "core/auth/oauth:registerClient",
    args: Schema.Struct({
      name: Schema.String,
      redirectUris: Schema.Array(Schema.String),
      applicationType: Schema.Literals(["native", "web"]),
    }),
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("registered"),
        clientId: OAuthClientId,
        name: Schema.String,
        redirectUris: Schema.Array(Schema.String),
        applicationType: Schema.Literals(["native", "web"]),
      }),
      Schema.Struct({
        outcome: Schema.Literal("invalid_redirect_uri"),
        description: Schema.String,
      }),
    ]),
  }),
  oauthStartAuth: serverMutation({
    name: "core.auth.oauth.startAuth",
    path: "core/auth/oauth:startAuth",
    args: Schema.Struct({
      clientId: Schema.String,
      redirectUri: Schema.String,
      resource: Schema.String,
      codeChallenge: Schema.String,
      clientState: Schema.optionalKey(Schema.String),
      requestedScopes: Schema.Array(Schema.String),
    }),
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("created"),
        requestId: OAuthAuthRequestId,
        expiresAt: EpochMillis,
      }),
      Schema.Struct({ outcome: Schema.Literal("invalid_client") }),
      Schema.Struct({ outcome: Schema.Literal("invalid_redirect_uri") }),
      Schema.Struct({ outcome: Schema.Literal("rate_limited") }),
    ]),
  }),
  oauthVerifyClientRedirect: serverQuery({
    name: "core.auth.oauth.verifyClientRedirect",
    path: "core/auth/oauth:verifyClientRedirect",
    args: Schema.Struct({
      clientId: Schema.String,
      redirectUri: Schema.String,
    }),
    result: Schema.Struct({ valid: Schema.Boolean }),
  }),
  oauthExchangeCode: serverMutation({
    name: "core.auth.oauth.exchangeCode",
    path: "core/auth/oauth:exchangeCode",
    args: Schema.Struct({
      requestId: Schema.String,
      codeSecretHash: Schema.String,
      clientId: Schema.String,
      redirectUri: Schema.String,
      resource: Schema.optionalKey(Schema.String),
      codeVerifier: Schema.String,
      accessTokenHash: Schema.String,
      refreshTokenHash: Schema.String,
    }),
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("issued"),
        keyId: ApiKeyId,
        expiresIn: Schema.Int,
        scope: Schema.String,
      }),
      Schema.Struct({ outcome: Schema.Literal("invalid_grant"), description: Schema.String }),
      Schema.Struct({ outcome: Schema.Literal("invalid_client"), description: Schema.String }),
    ]),
  }),
  oauthRefreshGrant: serverMutation({
    name: "core.auth.oauth.refreshGrant",
    path: "core/auth/oauth:refreshGrant",
    args: Schema.Struct({
      keyId: Schema.String,
      refreshSecretHash: Schema.String,
      clientId: Schema.String,
      resource: Schema.optionalKey(Schema.String),
      newAccessTokenHash: Schema.String,
      newRefreshTokenHash: Schema.String,
    }),
    result: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("issued"),
        keyId: ApiKeyId,
        expiresIn: Schema.Int,
        scope: Schema.String,
      }),
      Schema.Struct({ outcome: Schema.Literal("invalid_grant"), description: Schema.String }),
    ]),
  }),
  oauthRevokeToken: serverMutation({
    name: "core.auth.oauth.revokeToken",
    path: "core/auth/oauth:revokeToken",
    args: Schema.Struct({
      tokenKind: Schema.Literals(["access", "refresh"]),
      keyId: Schema.String,
      secretHash: Schema.String,
      clientId: Schema.optionalKey(Schema.String),
    }),
    result: Schema.Struct({ revoked: Schema.Boolean }),
  }),
  importAllowed: serverQuery({
    name: "movies.imports.mayImport",
    path: "movies/imports:mayImport",
    args: Schema.Struct({ userId: UserId }),
    result: Schema.Boolean,
  }),
  importTargets: serverQuery({
    name: "movies.imports.targets",
    path: "movies/imports:targets",
    args: Schema.Struct({ cursor: Cursor }),
    result: ImportPage({
      users: Schema.Array(Schema.Struct({ userId: UserId, username: Schema.String })),
    }),
  }),
  importLibraries: serverQuery({
    name: "movies.imports.libraries",
    path: "movies/imports:libraries",
    args: Schema.Struct({ cursor: Cursor }),
    result: ImportPage({
      libraries: Schema.Array(
        Schema.Struct({ libraryId: LibraryId, folders: Schema.Array(Schema.String) }),
      ),
    }),
  }),
  importCatalog: serverQuery({
    name: "movies.imports.catalog",
    path: "movies/imports:catalog",
    args: Schema.Struct({ cursor: Cursor }),
    result: ImportPage({ files: Schema.Array(CatalogFile) }),
  }),
  importProgress: serverQuery({
    name: "movies.imports.progress",
    path: "movies/imports:progress",
    args: Schema.Struct({ userId: UserId, cursor: Cursor }),
    result: ImportPage({ rows: Schema.Array(LocalProgress) }),
  }),
  importStart: serverMutation({
    name: "movies.imports.start",
    path: "movies/imports:start",
    args: Schema.Struct({
      requestedBy: UserId,
      source: MigrationSource,
      serverId: Schema.String,
      serverName: Schema.String,
      plan: ImportPlan,
    }),
    result: Schema.Struct({ importId: ImportId, jobId: JobId, created: Schema.Boolean }),
  }),
  importState: serverMutation({
    name: "movies.imports.state",
    path: "movies/imports:state",
    args: Schema.Struct({ lease: Lease }),
    result: LeaseAnswer(
      Schema.Struct({
        source: MigrationSource,
        serverId: Schema.String,
        serverName: Schema.String,
        plan: ImportPlan,
        checkpoint: ImportCheckpoint,
        imported: ImportedCounts,
      }),
    ),
  }),
  importAdvance: serverMutation({
    name: "movies.imports.advance",
    path: "movies/imports:advance",
    args: Schema.Struct({
      lease: Lease,
      at: ImportCheckpoint,
      to: ImportCheckpoint,
      unmatched: Schema.Int,
    }),
    result: LeaseAnswer(Schema.Struct({ at: ImportCheckpoint, imported: ImportedCounts })),
  }),
  importEnsureLibrary: serverMutation({
    name: "movies.imports.ensureLibrary",
    path: "movies/imports:ensureLibrary",
    args: Schema.Struct({ lease: Lease, at: ImportCheckpoint }),
    result: LeaseAnswer(Schema.Struct({ at: ImportCheckpoint, imported: ImportedCounts })),
  }),
  importScansPending: serverMutation({
    name: "movies.imports.scansPending",
    path: "movies/imports:scansPending",
    args: Schema.Struct({ lease: Lease }),
    result: LeaseAnswer(Schema.Struct({ pending: Schema.Int })),
  }),
  importSegments: serverMutation({
    name: "movies.imports.writeSegments",
    path: "movies/imports:writeSegments",
    args: Schema.Struct({
      lease: Lease,
      at: ImportCheckpoint,
      items: Schema.Array(SegmentImport),
    }),
    result: ImportWrote,
  }),
  importWatchState: serverMutation({
    name: "movies.imports.writeWatchState",
    path: "movies/imports:writeWatchState",
    args: Schema.Struct({
      lease: Lease,
      at: ImportCheckpoint,
      continueAt: Schema.optionalKey(ImportCheckpoint),
      unmatched: Schema.Int,
      items: Schema.Array(ImportWatchItem),
    }),
    result: ImportWrote,
  }),
  importCollections: serverMutation({
    name: "movies.imports.writeCollections",
    path: "movies/imports:writeCollections",
    args: Schema.Struct({
      lease: Lease,
      at: ImportCheckpoint,
      continueAt: Schema.optionalKey(ImportCheckpoint),
      items: Schema.Array(CollectionImport),
    }),
    result: ImportWrote,
  }),
  importEdits: serverMutation({
    name: "movies.imports.writeEdits",
    path: "movies/imports:writeEdits",
    args: Schema.Struct({
      lease: Lease,
      at: ImportCheckpoint,
      continueAt: Schema.optionalKey(ImportCheckpoint),
      items: Schema.Array(OverrideImport),
    }),
    result: ImportWrote,
  }),
} as const;

/** Keep marker requests short enough for a single Plex metadata URL. */
export const IMPORT_SEGMENT_FILES_MAX = 32;

/** The most watch items, or title edits, one import write takes. */
export const IMPORT_ITEMS_MAX = 500;

/** The most collections one import write takes. */
export const IMPORT_COLLECTIONS_MAX = 10;

/** What one import's plan holds at most; the core refuses to start a larger one. */
export const IMPORT_PLAN_MAX = {
  users: 200,
  pathMappings: 50,
  libraries: 50,
  libraryRoots: 50,
} as const;

/** The most members of one collection an import writes. */
export const IMPORT_MEMBERS_MAX = 1000;

/**
 * The most items one `movies/scanner:upsert` or `missing` call, or one `music/scanner:*` write,
 * takes (ADR 0024).
 */
export const SCANNER_BATCH_MAX = 500;

/**
 * The most files or paths one `photos/scanner:*` write takes, all of which it writes: at most 8 KiB
 * each (`photos/fit.ts`), so 2 MiB of the 16 MiB one call may write.
 */
export const PHOTOS_SCANNED_MAX = 256;

/** The most hashes one `music/art:inUse` call checks. */
export const MUSIC_ART_IN_USE_MAX = 200;

/** The most episodes one `applyMetadata` call takes. */
export const METADATA_EPISODES_MAX = 500;

/** The most file ids one `trickplayVersions` call asks about. */
export const TRICKPLAY_VERSIONS_MAX = 500;

/** The most archives one `core/backups:sync` call takes. */
export const BACKUP_SYNC_MAX = 500;
