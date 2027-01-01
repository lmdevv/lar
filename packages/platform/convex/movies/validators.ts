import { ordinaryKinds, segmentSources } from "@lar-media/contracts/segments";
import { v } from "convex/values";
import type { Validator } from "convex/values";

/** `T | null`, the stored and wire form of a field that may be empty. */
export const nullable = <T, FieldPaths extends string>(
  validator: Validator<T, "required", FieldPaths>,
) => v.union(validator, v.null());

/** A movie or a show. */
export const titleKind = v.union(v.literal("movie"), v.literal("show"));

/** How a title was identified: by its metadata, not at all, or by an admin who scans never undo. */
export const matchStatus = v.union(
  v.literal("matched"),
  v.literal("unmatched"),
  v.literal("manual"),
);

export const externalIds = v.object({
  tmdb: nullable(v.string()),
  imdb: nullable(v.string()),
  tvdb: nullable(v.string()),
});

/** Artwork keys the server serves. */
export const artwork = v.object({
  poster: nullable(v.string()),
  backdrop: nullable(v.string()),
  logo: nullable(v.string()),
});

export const communityRating = v.object({ value: v.number(), votes: nullable(v.number()) });

export const ratings = v.object({
  tmdb: nullable(communityRating),
  imdb: nullable(communityRating),
  rottenTomatoes: nullable(v.number()),
  metacritic: nullable(v.number()),
});

export const trailer = v.object({
  site: v.literal("youtube"),
  key: v.string(),
  name: nullable(v.string()),
});

export const showStatus = v.union(
  v.literal("returning"),
  v.literal("ended"),
  v.literal("canceled"),
  v.literal("in-production"),
  v.literal("planned"),
);

export const creditKind = v.union(
  v.literal("actor"),
  v.literal("guest-star"),
  v.literal("director"),
  v.literal("writer"),
  v.literal("creator"),
  v.literal("producer"),
  v.literal("composer"),
);

const hdrFormat = v.union(
  v.literal("none"),
  v.literal("hdr10"),
  v.literal("hdr10plus"),
  v.literal("hlg"),
  v.literal("dolby_vision"),
);

/** How a video stream says its pictures are scanned. */
const fieldOrder = v.union(
  v.literal("progressive"),
  v.literal("tff"),
  v.literal("bff"),
  v.literal("unknown"),
);

/** A CIE 1931 chromaticity. */
const chromaticity = v.object({ x: v.number(), y: v.number() });

/**
 * A video stream's colour as ffprobe reads it; mastering luminances and light levels in cd/m², with
 * the mastering display's primaries and white point where the stream gives them.
 */
const videoColour = v.object({
  transfer: v.optional(v.string()),
  primaries: v.optional(v.string()),
  matrix: v.optional(v.string()),
  range: v.optional(v.union(v.literal("limited"), v.literal("full"))),
  chromaLocation: v.optional(v.string()),
  mastering: v.optional(
    v.object({
      minLuminance: v.number(),
      maxLuminance: v.number(),
      primaries: v.optional(
        v.object({
          red: chromaticity,
          green: chromaticity,
          blue: chromaticity,
          whitePoint: chromaticity,
        }),
      ),
    }),
  ),
  contentLight: v.optional(v.object({ maxCll: v.number(), maxFall: v.number() })),
});

/** A Dolby Vision stream's profile, level, and base layer signal compatibility id. */
const dolbyVision = v.object({ profile: v.number(), level: v.number(), compatibility: v.number() });

const videoStream = v.object({
  index: v.number(),
  codec: v.string(),
  profile: nullable(v.string()),
  level: v.optional(v.number()),
  width: v.number(),
  height: v.number(),
  frameRate: nullable(v.number()),
  bitDepth: nullable(v.number()),
  pixelFormat: nullable(v.string()),
  hdr: hdrFormat,
  bitRate: nullable(v.number()),
  /** Absent for a file last scanned before field orders were read. */
  fieldOrder: v.optional(fieldOrder),
  /** Absent for a file last scanned before colours were read. */
  colour: v.optional(videoColour),
  /** Present for a Dolby Vision stream scanned since its configuration was read. */
  dolbyVision: v.optional(dolbyVision),
  /**
   * Whether the stream's first decodable picture carries a Dolby Vision RPU. Absent where that is
   * not known, and for a file last scanned before it was read.
   */
  dolbyVisionRpu: v.optional(v.boolean()),
});

const audioStream = v.object({
  index: v.number(),
  codec: v.string(),
  profile: nullable(v.string()),
  channels: v.number(),
  channelLayout: nullable(v.string()),
  sampleRate: v.optional(v.number()),
  language: nullable(v.string()),
  title: nullable(v.string()),
  default: v.boolean(),
  bitRate: nullable(v.number()),
  endMs: v.optional(v.number()),
});

const subtitleStream = v.object({
  index: v.number(),
  codec: v.string(),
  kind: v.union(v.literal("text"), v.literal("image")),
  language: nullable(v.string()),
  title: nullable(v.string()),
  default: v.boolean(),
  forced: v.boolean(),
  hearingImpaired: v.optional(v.boolean()),
});

const chapter = v.object({
  startMs: v.number(),
  endMs: v.number(),
  title: nullable(v.string()),
});

const segmentFields = {
  startMs: v.number(),
  endMs: v.number(),
  confidence: v.number(),
  source: v.union(...segmentSources.map((source) => v.literal(source))),
};

const ordinaryKind = v.union(...ordinaryKinds.map((kind) => v.literal(kind)));

/** Only credits carry the decision about scenes that follow them. */
export const mediaSegment = v.union(
  v.object({ ...segmentFields, kind: ordinaryKind }),
  v.object({ ...segmentFields, kind: v.literal("credits"), final: v.boolean() }),
);

/** A deleted interval that automatic results for this file must respect. */
export const suppressedSegment = v.object({
  startMs: v.number(),
  endMs: v.number(),
  kind: v.union(ordinaryKind, v.literal("credits")),
});

/** What ffprobe found in a file, as the scanner reads it. */
export const probe = v.object({
  container: v.string(),
  formatName: v.optional(v.string()),
  durationMs: v.number(),
  startMs: v.optional(v.number()),
  bitRate: nullable(v.number()),
  video: v.array(videoStream),
  audio: v.array(audioStream),
  subtitles: v.array(subtitleStream),
  chapters: v.array(chapter),
  unsafeChapters: v.optional(v.boolean()),
});

/** Where a file's scrub thumbnails are and how they are laid out. */
export const trickplayManifest = v.object({
  version: v.string(),
  intervalMs: v.number(),
  tileWidth: v.number(),
  tileHeight: v.number(),
  columns: v.number(),
  rows: v.number(),
  thumbnailCount: v.number(),
  sheetCount: v.number(),
});

/**
 * A file's scrub thumbnails as stored: queued or running (`pending`, with the core job), made
 * (`ready`), or given up on (`failed`), each for the file at `sizeBytes` and `mtimeMs`. Absent
 * means none were asked for.
 */
export const trickplayState = v.union(
  v.object({
    status: v.literal("pending"),
    jobId: v.id("jobs"),
    sizeBytes: v.number(),
    mtimeMs: v.number(),
  }),
  v.object({
    status: v.literal("ready"),
    sizeBytes: v.number(),
    mtimeMs: v.number(),
    manifest: trickplayManifest,
  }),
  v.object({ status: v.literal("failed"), sizeBytes: v.number(), mtimeMs: v.number() }),
);

/** A track in the server data folder, linked to one edition. */
export const savedSubtitle = v.object({
  id: v.string(),
  providerId: v.number(),
  language: v.string(),
  title: v.string(),
  hearingImpaired: v.boolean(),
  /** OpenSubtitles knows it as made for this very file, by the file's hash. */
  exact: v.optional(v.boolean()),
});

/**
 * What a check of a subtitle file's timing found. The subtitle file is never changed: the server
 * applies `map` as it delivers it.
 */
export const subtitleTiming = v.object({
  /** A downloaded subtitle's id, or the track ID of one beside the video. */
  trackId: v.string(),
  /** The video it was checked against: the media file's `size:mtime`. */
  revision: v.string(),
  /** The subtitle file that was checked: its `size:mtime`. */
  source: v.string(),
  /** It belongs elsewhere (`map`), it already fits, or no timing could be proven. */
  outcome: v.union(v.literal("moved"), v.literal("fits"), v.literal("unproven")),
  /** What proved it: another subtitle track of the file, or its audio. */
  evidence: nullable(v.union(v.literal("track"), v.literal("audio"))),
  /** An editor chose the subtitle's own timing over `map`. */
  original: v.boolean(),
  map: v.array(v.object({ fromMs: v.number(), rate: v.number(), offsetMs: v.number() })),
});

/** A subtitle file beside a media file. */
export const externalSubtitle = v.object({
  fileName: v.string(),
  codec: v.string(),
  language: nullable(v.string()),
  title: v.optional(v.string()),
  forced: v.boolean(),
  hearingImpaired: v.optional(v.boolean()),
  default: v.optional(v.boolean()),
});

/** What an admin set on a title; presentation prefers it and scans never overwrite it. */
export const metadataOverrides = v.object({
  name: v.optional(v.string()),
  sortName: v.optional(v.string()),
  year: v.optional(v.number()),
  overview: v.optional(v.string()),
  certification: v.optional(v.string()),
  ageRating: v.optional(v.number()),
});

/** A title as the scanner or a metadata job read it. */
export const scannedTitle = v.object({
  kind: titleKind,
  /** Identifies the title within its library across scans, such as `tmdb:603`. */
  matchKey: v.string(),
  name: v.string(),
  sortName: nullable(v.string()),
  year: nullable(v.number()),
  overview: nullable(v.string()),
  tagline: nullable(v.string()),
  genres: v.array(v.string()),
  certification: nullable(v.string()),
  /** The minimum viewer age the certification asks for, or null when unrated. */
  ageRating: nullable(v.number()),
  runtimeMs: nullable(v.number()),
  artwork,
  externalIds,
  matchStatus: v.union(v.literal("matched"), v.literal("unmatched")),
  originalName: v.optional(nullable(v.string())),
  releaseDate: v.optional(nullable(v.string())),
  status: v.optional(nullable(showStatus)),
  originalLanguage: v.optional(nullable(v.string())),
  studios: v.optional(v.array(v.string())),
  countries: v.optional(v.array(v.string())),
  tags: v.optional(v.array(v.string())),
  ratings: v.optional(ratings),
  trailer: v.optional(nullable(trailer)),
  recommendations: v.optional(v.array(v.string())),
});

/** An episode as the scanner or a metadata job read it, with its season's details. */
export const scannedEpisode = v.object({
  seasonNumber: v.number(),
  episodeNumber: v.number(),
  name: nullable(v.string()),
  overview: nullable(v.string()),
  airDate: nullable(v.string()),
  runtimeMs: nullable(v.number()),
  still: nullable(v.string()),
  seasonName: nullable(v.string()),
  seasonPoster: nullable(v.string()),
  rating: v.optional(nullable(communityRating)),
  externalIds: v.optional(externalIds),
  seasonExternalIds: v.optional(externalIds),
  preserveExistingMetadata: v.optional(v.boolean()),
});

/** A media file the scanner found. */
export const scannedFile = v.object({
  path: v.string(),
  sizeBytes: v.number(),
  mtimeMs: v.number(),
  probe,
  externalSubtitles: v.array(externalSubtitle),
  versionName: nullable(v.string()),
  /** A digest of the companions the scan read (NFO, artwork, subtitles), to notice their edits. */
  sidecarDigest: v.optional(v.string()),
  /** The revision of the media service's reader that made `probe`, so a later one reads again. */
  probeRevision: v.number(),
});

/**
 * A file the scanner found unchanged but probed again for a newer reader revision: the size and
 * modification time it was found with, and its new probe.
 */
export const reprobedFile = v.object({
  path: v.string(),
  sizeBytes: v.number(),
  mtimeMs: v.number(),
  probe,
  probeRevision: v.number(),
});

const extraKind = v.union(
  v.literal("trailer"),
  v.literal("featurette"),
  v.literal("behind-the-scenes"),
  v.literal("deleted-scene"),
  v.literal("interview"),
  v.literal("scene"),
  v.literal("short"),
  v.literal("extra"),
);

export const extraFields = {
  kind: extraKind,
  title: v.string(),
  seasonNumber: nullable(v.number()),
};

export const scannedExtra = v.object({
  path: v.string(),
  titleId: v.id("titles"),
  file: nullable(scannedFile),
  ...extraFields,
});

/** One file the scanner found, with the title and episode it belongs to. */
export const scannedItem = v.object({
  file: scannedFile,
  title: scannedTitle,
  episode: nullable(scannedEpisode),
});

/** Where an upserted file landed, and the digests that let the scanner skip unchanged credits. */
export const upsertedFile = v.object({
  path: v.string(),
  fileId: v.id("mediaFiles"),
  titleId: v.id("titles"),
  episodeId: nullable(v.id("episodes")),
  titleCreditsHash: nullable(v.string()),
  episodeCreditsHash: nullable(v.string()),
  collectionHash: nullable(v.string()),
});

/** What the catalog knows of a file, so a scan can skip it while it is unchanged. */
export const knownFile = v.object({
  isExtra: v.boolean(),
  titleId: v.id("titles"),
  path: v.string(),
  sizeBytes: v.number(),
  mtimeMs: v.number(),
  missing: v.boolean(),
  sidecarDigest: nullable(v.string()),
  probeRevision: nullable(v.number()),
});

export const scannedPerson = v.object({
  name: v.string(),
  externalIds,
  profile: nullable(v.string()),
});

export const scannedCredit = v.object({
  person: scannedPerson,
  kind: creditKind,
  role: nullable(v.string()),
  order: v.number(),
});

export const scannedCollection = v.object({
  /** `tmdb:<id>` for a TMDB collection, `set:<name>` for an NFO set. */
  sourceKey: v.string(),
  name: v.string(),
  overview: nullable(v.string()),
  poster: nullable(v.string()),
  backdrop: nullable(v.string()),
});

export const scannedPersonDetails = v.object({
  name: v.string(),
  externalIds,
  profile: nullable(v.string()),
  biography: nullable(v.string()),
  birthDate: nullable(v.string()),
  deathDate: nullable(v.string()),
  birthPlace: nullable(v.string()),
  knownFor: nullable(v.string()),
});

export const importPhase = v.union(
  v.literal("libraries"),
  v.literal("scanning"),
  v.literal("watchState"),
  v.literal("collections"),
  v.literal("overrides"),
  v.literal("done"),
);

/**
 * Where an import resumes: its phase, the unit within it (the user index while writing watch
 * state, the member index of the current collection), and the cursor (the planned library's
 * index, the item index within the user, or the collection or title index).
 */
export const importCheckpoint = v.object({
  phase: importPhase,
  afterFileId: v.optional(v.id("mediaFiles")),
  unit: v.number(),
  cursor: v.number(),
});

/** What an import has written so far, for its run's screens. */
export const importedCounts = v.object({
  librariesAdded: v.number(),
  watched: v.number(),
  inProgress: v.number(),
  favorites: v.number(),
  collections: v.number(),
  overrides: v.number(),
  /** Items where the core kept its own, more recent progress. */
  keptLocal: v.number(),
  unmatched: v.number(),
});

/** Source credentials the server sealed under its own key; the core cannot open them. */
export const sealedCredentials = v.object({
  version: v.literal(1),
  nonce: v.string(),
  ciphertext: v.string(),
});

const importHistory = v.union(v.literal("full"), v.literal("plays"));

/**
 * Who sees a library an import adds besides its requester, who manages it: everyone in the
 * household, when every source user could see the source library; otherwise the core users of the
 * plan's users at `users` (indexes into the plan's users) whom the source let see it, and every
 * current owner and admin, who alone see it when the source did not say.
 */
export const plannedAccess = v.union(
  v.object({ kind: v.literal("everyone") }),
  v.object({ kind: v.literal("users"), users: v.array(v.number()) }),
);

/** A source library and its folders on this host, which an import covers with libraries. */
export const plannedLibrary = v.object({
  name: v.string(),
  roots: v.array(v.string()),
  access: plannedAccess,
});

/** Everything an import needs to run again after a restart, bounded where `start` parses it. */
export const importPlan = v.object({
  sourceUrl: v.string(),
  credentials: sealedCredentials,
  /** Each mapped source user and the core user their history goes to; unmapped ones are absent. */
  users: v.array(
    v.object({ sourceUserId: v.string(), userId: v.id("users"), history: importHistory }),
  ),
  pathMappings: v.array(v.object({ from: v.string(), to: v.string() })),
  libraries: v.array(plannedLibrary),
});
