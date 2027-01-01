import { ordinaryKinds, segmentSources } from "@lar-media/contracts/segments";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import type { Validator } from "convex/values";

import { mutation, query } from "./command.ts";
import type { Command } from "./command.ts";
import { canceled } from "./core.ts";

const nullable = <T, FieldPaths extends string>(validator: Validator<T, "required", FieldPaths>) =>
  v.union(validator, v.null());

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

const titleKind = v.union(v.literal("movie"), v.literal("show"));

const matchStatus = v.union(v.literal("matched"), v.literal("unmatched"), v.literal("manual"));

const externalIds = v.object({
  tmdb: nullable(v.string()),
  imdb: nullable(v.string()),
  tvdb: nullable(v.string()),
});

/** Artwork keys the server serves. */
const artwork = v.object({
  poster: nullable(v.string()),
  backdrop: nullable(v.string()),
  logo: nullable(v.string()),
});

const communityRating = v.object({ value: v.number(), votes: nullable(v.number()) });

const ratings = v.object({
  tmdb: nullable(communityRating),
  imdb: nullable(communityRating),
  rottenTomatoes: nullable(v.number()),
  metacritic: nullable(v.number()),
});

const trailer = v.object({
  site: v.literal("youtube"),
  key: v.string(),
  name: nullable(v.string()),
});

const showStatus = v.union(
  v.literal("returning"),
  v.literal("ended"),
  v.literal("canceled"),
  v.literal("in-production"),
  v.literal("planned"),
);

const creditKind = v.union(
  v.literal("actor"),
  v.literal("guest-star"),
  v.literal("director"),
  v.literal("writer"),
  v.literal("creator"),
  v.literal("producer"),
  v.literal("composer"),
);

const credit = v.object({
  personId: v.id("people"),
  name: v.string(),
  kind: creditKind,
  role: nullable(v.string()),
  profile: nullable(v.string()),
  order: v.number(),
});

const hdrFormat = v.union(
  v.literal("none"),
  v.literal("hdr10"),
  v.literal("hdr10plus"),
  v.literal("hlg"),
  v.literal("dolby_vision"),
);

/**
 * How a video stream says its pictures are scanned: whole pictures, two fields with the top or
 * bottom one first, or nothing either way.
 */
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
  /** Whether the stream's first picture carries a Dolby Vision RPU; absent when not known. */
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

const chapter = v.object({ startMs: v.number(), endMs: v.number(), title: nullable(v.string()) });

const probe = v.object({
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

const trickplayManifest = v.object({
  version: v.string(),
  intervalMs: v.number(),
  tileWidth: v.number(),
  tileHeight: v.number(),
  columns: v.number(),
  rows: v.number(),
  thumbnailCount: v.number(),
  sheetCount: v.number(),
});

/** How a subtitle file is timed to its video. The subtitle file itself never changes. */
const subtitleTiming = v.object({
  /**
   * `pending` while it is checked, `synced` when shown with the timing found, `original` when an
   * editor chose its own timing over that, `fits` when its own timing is right, and `unproven`
   * when the video gives no proof of another, which leaves its own.
   */
  state: v.union(
    v.literal("pending"),
    v.literal("synced"),
    v.literal("original"),
    v.literal("fits"),
    v.literal("unproven"),
  ),
  /** What proved it: another subtitle track of the file, or its audio. */
  evidence: nullable(v.union(v.literal("track"), v.literal("audio"))),
  /** The timing found: from `fromMs` of the subtitle on, a time plays at `time * rate + offsetMs`. */
  map: v.array(v.object({ fromMs: v.number(), rate: v.number(), offsetMs: v.number() })),
});

const externalSubtitle = v.object({
  fileName: v.string(),
  codec: v.string(),
  language: nullable(v.string()),
  title: v.optional(v.string()),
  forced: v.boolean(),
  hearingImpaired: v.optional(v.boolean()),
  default: v.optional(v.boolean()),
});

const segmentTimes = { startMs: v.number(), endMs: v.number() };

const skipKind = v.union(...ordinaryKinds.map((kind) => v.literal(kind)));

const segmentFields = {
  ...segmentTimes,
  confidence: v.number(),
  source: v.union(...segmentSources.map((source) => v.literal(source))),
};

const mediaSegment = v.union(
  v.object({ ...segmentFields, kind: v.literal("credits"), final: v.boolean() }),
  v.object({ ...segmentFields, kind: skipKind }),
);

/** A file on disk without its path: what a player needs to choose tracks and scrub. */
const mediaFile = v.object({
  id: v.id("mediaFiles"),
  titleId: v.id("titles"),
  episodeId: nullable(v.id("episodes")),
  extraTitle: v.optional(v.string()),
  versionName: nullable(v.string()),
  sizeBytes: v.number(),
  probe,
  segments: v.optional(v.array(mediaSegment)),
  externalSubtitles: v.array(externalSubtitle),
  hdr: v.boolean(),
  trickplay: nullable(trickplayManifest),
});

/** One version of a movie or an episode to choose, `lastPlayed` when your progress names it. */
const mediaVersion = v.object({
  id: v.id("mediaFiles"),
  versionName: nullable(v.string()),
  width: nullable(v.number()),
  height: nullable(v.number()),
  hdr: hdrFormat,
  videoCodec: nullable(v.string()),
  videoProfile: nullable(v.string()),
  videoLevel: nullable(v.number()),
  videoBitDepth: nullable(v.number()),
  /** The primary video stream's Dolby Vision configuration record. */
  dolbyVision: v.optional(dolbyVision),
  /** Whether the primary video stream's first picture carries a Dolby Vision RPU; absent when not known. */
  dolbyVisionRpu: v.optional(v.boolean()),
  /** The colour the primary video stream states, absent for a file scanned before colours were read. */
  videoColour: v.optional(v.object({ transfer: v.optional(v.string()) })),
  audioCodec: nullable(v.string()),
  audioChannels: nullable(v.number()),
  audioTracks: v.number(),
  container: v.string(),
  sizeBytes: v.number(),
  durationMs: v.number(),
  lastPlayed: v.boolean(),
});

const dynamicRange = v.union(
  v.literal("sdr"),
  v.literal("hdr10"),
  v.literal("hlg"),
  v.literal("dolby-vision"),
);

/** What a device plays directly, so starting playback can prefer a version it needs no encoder for. */
const clientCapabilities = v.object({
  containers: v.array(
    v.union(
      v.literal("mp4"),
      v.literal("mov"),
      v.literal("mkv"),
      v.literal("webm"),
      v.literal("avi"),
      v.literal("ts"),
      v.literal("other"),
    ),
  ),
  videoCodecs: v.array(
    v.object({
      codec: v.string(),
      profiles: v.optional(v.array(v.string())),
      maxLevel: v.optional(v.number()),
      maxBitDepth: v.optional(v.number()),
      dynamicRanges: v.optional(v.array(dynamicRange)),
    }),
  ),
  audioCodecs: v.array(v.object({ codec: v.string(), maxChannels: v.optional(v.number()) })),
  maxWidth: v.number(),
  maxHeight: v.number(),
  hls: v.boolean(),
  mse: v.boolean(),
});

const progress = v.object({
  positionMs: v.number(),
  durationMs: v.number(),
  watched: v.boolean(),
  updatedAt: v.number(),
});

const titleCardFields = {
  id: v.id("titles"),
  kind: titleKind,
  name: v.string(),
  year: nullable(v.number()),
  certification: nullable(v.string()),
  /** The minimum viewer age, an admin's over the scanned one; null is unrated. */
  ageRating: nullable(v.number()),
  runtimeMs: nullable(v.number()),
  genres: v.array(v.string()),
  artwork,
  /** Whether any of its files is on disk. */
  available: v.boolean(),
  addedAt: v.number(),
};

/** A movie or a show in a row or a list, with an admin's edits applied. */
const titleCard = v.object(titleCardFields);

const episodeCardFields = {
  id: v.id("episodes"),
  titleId: v.id("titles"),
  seasonId: v.id("seasons"),
  seasonNumber: v.number(),
  episodeNumber: v.number(),
  name: v.string(),
  overview: nullable(v.string()),
  airDate: nullable(v.string()),
  runtimeMs: nullable(v.number()),
  still: nullable(v.string()),
  rating: nullable(v.number()),
  externalIds,
  available: v.boolean(),
};

/** An episode with your progress. */
const episode = v.object({ ...episodeCardFields, progress: nullable(progress) });

const episodeFactsFields = { ...episodeCardFields, credits: v.array(credit) };

/** What anyone who may see an episode may see of it: a season's row without anyone's progress. */
const episodeFacts = v.object(episodeFactsFields);

const season = v.object({
  id: v.id("seasons"),
  seasonNumber: v.number(),
  name: v.string(),
  poster: nullable(v.string()),
  episodeCount: v.number(),
  externalIds,
});

/**
 * What anyone who may see a title may see of it: a household member's page and a guest's both
 * show these. Nothing here is a person's own or names the household's library.
 */
const titleFactsFields = {
  ...titleCardFields,
  overview: nullable(v.string()),
  tagline: nullable(v.string()),
  externalIds,
  originalName: nullable(v.string()),
  releaseDate: nullable(v.string()),
  status: nullable(showStatus),
  originalLanguage: nullable(v.string()),
  studios: v.array(v.string()),
  countries: v.array(v.string()),
  ratings,
  trailer: nullable(trailer),
  cast: v.array(credit),
  crew: v.array(credit),
  seasons: v.array(season),
};

/** A title's page for a household member: its facts, its library's records, and your progress. */
const titleDetail = v.object({
  ...titleFactsFields,
  libraryId: v.id("libraries"),
  sortName: v.string(),
  matchStatus,
  tags: v.array(v.string()),
  collection: nullable(v.object({ id: v.id("collections"), name: v.string() })),
  /** A movie's files on disk; a show's are on its episodes. */
  files: v.array(mediaFile),
  versions: v.array(mediaVersion),
  /** A movie's progress; a show's is on its episodes. */
  progress: nullable(progress),
  /** The episode a show's Play button starts, null for a movie or a show with no episodes. */
  nextEpisode: nullable(episode),
  inMyList: v.boolean(),
});

/** Something to resume, or the next episode of a show whose latest episode you finished. */
const continueWatchingItem = v.object({
  reason: v.union(v.literal("resume"), v.literal("next")),
  title: titleCard,
  episode: nullable(episode),
  progress: nullable(progress),
});

const historyEntry = v.object({
  title: titleCard,
  episode: nullable(episode),
  progress,
  lastPlayedAt: v.number(),
});

/** One start of a movie or an episode in your viewing history, with the names it had then. */
const viewing = v.object({
  titleId: v.id("titles"),
  episodeId: nullable(v.id("episodes")),
  fileId: v.id("mediaFiles"),
  /** The movie's or the show's name when it played. */
  name: v.string(),
  /** The episode's place and name when it played; null for a movie. */
  episode: nullable(
    v.object({ seasonNumber: v.number(), episodeNumber: v.number(), name: v.string() }),
  ),
  /**
   * Streamed: the server's time when it started the playback, before loading and any resume
   * prompt. A download: the phone's meter start on the server's clock, no later than it arrived.
   */
  startedAt: v.number(),
  /**
   * Streamed: the server's time when it handled the newest report it kept. A download: the
   * phone's newest checkpoint on the server's clock, no later than it arrived.
   */
  lastAt: v.number(),
  /**
   * How long the picture played, as the player counted it: pauses, stalls, and skipped stretches
   * count nothing. The highest count its reports gave, each cut at a day and checked
   * against no clock.
   */
  watchedMs: v.number(),
  /** Where playback was at its first report and at its last. */
  fromPositionMs: v.number(),
  toPositionMs: v.number(),
  durationMs: v.number(),
  /** Whether any of it played in a group session. */
  session: v.boolean(),
  /** Whether it played from a download, offline. */
  offline: v.boolean(),
  /** The device it played on, when known. */
  deviceId: nullable(v.id("devices")),
  /** The device's offset from UTC as it played, in minutes. */
  utcOffsetMinutes: v.number(),
});

const curation = {
  overview: v.optional(nullable(v.string())),
  artworkTitleId: v.optional(nullable(v.id("titles"))),
  dryRun: v.optional(v.boolean()),
};

const collectionPlan = v.object({
  collectionId: nullable(v.id("collections")),
  name: v.string(),
  titleIds: v.array(v.id("titles")),
  dryRun: v.boolean(),
});

const collection = v.object({
  /** Only a complete, editable collection supplies a revision for edit and delete. */
  revision: nullable(v.string()),
  artworkTitleId: nullable(v.id("titles")),
  id: v.id("collections"),
  name: v.string(),
  overview: nullable(v.string()),
  artwork: v.object({ poster: nullable(v.string()), backdrop: nullable(v.string()) }),
  /** The titles of the collection you may see, in its order. */
  titles: v.array(titleCard),
});

const personCard = v.object({
  id: v.id("people"),
  name: v.string(),
  profile: nullable(v.string()),
  knownFor: nullable(v.string()),
});

const personDetail = v.object({
  id: v.id("people"),
  name: v.string(),
  profile: nullable(v.string()),
  externalIds,
  biography: nullable(v.string()),
  birthDate: nullable(v.string()),
  deathDate: nullable(v.string()),
  birthPlace: nullable(v.string()),
  knownFor: nullable(v.string()),
  /** A biography is on its way: none yet, and TMDB knows the person. */
  detailsPending: v.boolean(),
  credits: v.array(
    v.object({
      title: titleCard,
      kind: creditKind,
      role: nullable(v.string()),
      episodeCount: v.number(),
    }),
  ),
});

const titleSort = v.union(v.literal("name"), v.literal("added"), v.literal("year"));

const metadataOverrides = v.object({
  name: v.optional(v.string()),
  sortName: v.optional(v.string()),
  year: v.optional(v.number()),
  overview: v.optional(v.string()),
  certification: v.optional(v.string()),
  ageRating: v.optional(v.number()),
});

const metadataField = v.union(
  v.literal("name"),
  v.literal("sortName"),
  v.literal("year"),
  v.literal("overview"),
  v.literal("certification"),
  v.literal("ageRating"),
);

const progressEvent = v.union(
  v.literal("tick"),
  v.literal("pause"),
  v.literal("resume"),
  v.literal("seek"),
  v.literal("ended"),
);

const progressReceipt = v.object({ applied: v.boolean(), watched: v.boolean() });

const watchTarget = {
  titleId: v.id("titles"),
  /** An episode of the show; omit to mean a movie, or every episode of a show. */
  episodeId: v.optional(v.id("episodes")),
};

const jobStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("canceled"),
);

/**
 * One run of the Jellyfin or Plex importer: its server, its job, the phase it reached, and what it
 * wrote. The server's import flow connects, previews, and starts runs; these commands read them,
 * for owners and admins only, which the handlers decide through `can()`.
 */
const importRun = v.object({
  importId: v.id("imports"),
  source: v.union(v.literal("jellyfin"), v.literal("plex")),
  serverName: v.string(),
  createdAt: v.number(),
  phase: v.union(
    v.literal("libraries"),
    v.literal("scanning"),
    v.literal("watchState"),
    v.literal("collections"),
    v.literal("overrides"),
    v.literal("done"),
  ),
  /** How many source users the run maps onto users here. */
  users: v.number(),
  imported: v.object({
    librariesAdded: v.number(),
    watched: v.number(),
    inProgress: v.number(),
    favorites: v.number(),
    collections: v.number(),
    overrides: v.number(),
    keptLocal: v.number(),
    unmatched: v.number(),
  }),
  job: v.object({
    jobId: v.id("jobs"),
    status: jobStatus,
    done: v.number(),
    total: v.union(v.number(), v.null()),
    message: v.union(v.string(), v.null()),
    error: v.union(v.string(), v.null()),
    /** When the attempt running now started; null unless it runs. */
    startedAt: v.union(v.number(), v.null()),
    /** Claims so far, the latest attempt's number; a cancel names the attempt it saw. */
    attempt: v.number(),
    /** True while a cancel waits for the running import's worker to stop. */
    canceling: v.boolean(),
    finishedAt: v.union(v.number(), v.null()),
  }),
});

/** Which of a library's files to list: every file, the missing ones, or those of unmatched titles. */
const libraryFileFilter = v.union(v.literal("all"), v.literal("missing"), v.literal("unmatched"));

/**
 * One file of a library as its managers review it: where it is, its picture and size, whether a
 * scan still finds it, and the title and episode it plays with their match.
 */
const libraryFile = v.object({
  id: v.id("mediaFiles"),
  path: v.string(),
  version: mediaVersion,
  missing: v.boolean(),
  /** When a scan first missed it; null while it is on disk. */
  missingSince: nullable(v.number()),
  title: v.object({
    id: v.id("titles"),
    kind: titleKind,
    name: v.string(),
    year: nullable(v.number()),
    poster: nullable(v.string()),
    matchStatus,
  }),
  episode: nullable(
    v.object({
      id: v.id("episodes"),
      seasonNumber: v.number(),
      episodeNumber: v.number(),
    }),
  ),
});

const playbackItem = v.union(
  v.object({ type: v.literal("title"), id: v.id("titles") }),
  v.object({ type: v.literal("episode"), id: v.id("episodes") }),
  v.object({ type: v.literal("file"), id: v.id("mediaFiles") }),
);

const playlistId = v.id("videoPlaylists");

const itemId = v.id("videoPlaylistItems");

const playlistRole = v.union(v.literal("viewer"), v.literal("collaborator"));

const playlist = v.object({
  playlistId,
  name: v.string(),
  description: nullable(v.string()),
  access: v.union(playlistRole, v.literal("owner")),
});

const video = v.object({
  titleId: v.id("titles"),
  episodeId: nullable(v.id("episodes")),
  name: v.string(),
  available: v.boolean(),
});

const playlistEntry = v.object({ itemId, video: nullable(video) });

const manualSegment = v.union(
  v.object({ ...segmentTimes, kind: skipKind }),
  v.object({ ...segmentTimes, kind: v.literal("credits"), final: v.boolean() }),
);

const suppressedIntervals = v.array(
  v.object({ ...segmentTimes, kind: v.union(skipKind, v.literal("credits")) }),
);

const segmentDetails = {
  fileId: v.id("mediaFiles"),
  revision: v.number(),
  durationMs: v.number(),
  canEdit: v.boolean(),
  segments: v.array(mediaSegment),
  suppressed: suppressedIntervals,
  seed: v.boolean(),
};

/**
 * The movies commands (D62). Everything a person keeps (progress,
 * history, their list) is theirs alone (D36); nothing is keyed by a profile.
 */
export const movies = [
  query("movies.playback.get", {
    summary:
      "Describe an item you may play: its title's facts, the episode it names, and only its permitted versions, with ticketed artwork",
    scope: "movies:play",
    args: { item: playbackItem },
    result: v.object({
      ...titleFactsFields,
      /** The episode the item names: an episode, or the episode a file plays; null for a title. */
      episode: nullable(episodeFacts),
      versions: v.array(mediaVersion),
    }),
  }),
  query("movies.playback.seasons", {
    summary: "Page the seasons of a show you may play",
    scope: "movies:play",
    args: { titleId: v.id("titles"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(season),
  }),
  query("movies.playback.episodes", {
    summary:
      "Page a playable show's episodes in one season; describe an episode to get its versions",
    scope: "movies:play",
    args: {
      titleId: v.id("titles"),
      seasonNumber: v.number(),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(episodeFacts),
  }),
  query("movies.titles.home", {
    summary:
      "Show your home rows: a featured title, continue watching, your list, and the newest movies and shows",
    scope: "movies:read",
    args: {},
    result: v.object({
      featured: nullable(titleCard),
      /**
       * What Home's billboard shows of `featured` beyond its card, as `movies.titles.get` answers
       * it. Absent when nothing is featured, when the call's reads could not pay for it, and from
       * a server without this field; a client then asks `movies.titles.get`.
       */
      featuredDetail: v.optional(
        v.object({
          id: v.id("titles"),
          overview: nullable(v.string()),
          seasonCount: v.number(),
          /** A movie's best version, for its badges; null for a show, whose files are on its episodes. */
          version: nullable(mediaVersion),
          /** A movie's progress; a show's is on `nextEpisode`. */
          progress: nullable(progress),
          /** The episode a show's Play button starts; null for a movie or a show with no episodes. */
          nextEpisode: nullable(episode),
          inMyList: v.boolean(),
        }),
      ),
      continueWatching: v.array(continueWatchingItem),
      myList: v.array(titleCard),
      recentlyAddedMovies: v.array(titleCard),
      recentlyAddedShows: v.array(titleCard),
    }),
  }),
  query("movies.titles.list", {
    summary:
      "List the movies and shows you may see, a library at a time, by name unless sorted otherwise",
    scope: "movies:read",
    args: {
      paginationOpts: paginationOptsValidator,
      libraryId: v.optional(v.id("libraries")),
      kind: v.optional(titleKind),
      sort: v.optional(titleSort),
      genre: v.optional(v.string()),
      yearFrom: v.optional(v.number()),
      yearTo: v.optional(v.number()),
      studio: v.optional(v.string()),
      minRating: v.optional(v.number()),
    },
    result: paginationResultValidator(titleCard),
  }),
  query("movies.titles.genres", {
    summary: "List the genres of the titles you may see, most common first",
    scope: "movies:read",
    args: { kind: v.optional(titleKind) },
    result: v.array(v.object({ name: v.string(), count: v.number() })),
  }),
  query("movies.titles.search", {
    summary: "Search the titles you may see by name",
    scope: "movies:read",
    args: { query: v.string(), limit: v.optional(v.number()) },
    result: v.array(titleCard),
  }),
  query("movies.titles.similar", {
    summary: "Show titles like this one that you may see",
    scope: "movies:read",
    args: { titleId: v.id("titles"), limit: v.optional(v.number()) },
    result: v.array(titleCard),
  }),
  query("movies.titles.get", {
    summary:
      "Show a movie or show with its seasons, versions, cast and crew, and your progress and list",
    scope: "movies:read",
    args: { titleId: v.id("titles") },
    result: titleDetail,
  }),
  query("movies.titles.versions", {
    summary:
      "List the versions on disk of a movie or an episode, best quality first; for a show without an episode, the one its Play button starts",
    scope: "movies:read",
    args: {
      titleId: v.id("titles"),
      /**
       * An episode of the show. Omit for a movie, or for the episode a show's Play button starts:
       * none for a show with no episodes.
       */
      episodeId: v.optional(v.id("episodes")),
    },
    result: v.array(mediaVersion),
  }),
  query("movies.titles.episodes", {
    summary:
      "List a season's episodes in order with your progress and their credits; without a season, the one the show's page opens on",
    scope: "movies:read",
    args: {
      titleId: v.id("titles"),
      /**
       * Omit for the season a show's page opens on: its next episode's, else its first regular
       * season, else its first. Every page after the first names the season.
       */
      seasonNumber: v.optional(v.number()),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(
      v.object({ ...episodeFactsFields, progress: nullable(progress) }),
    ),
  }),
  query("movies.titles.episode", {
    summary:
      "Show an episode you can play with its show and your progress, as a group session names it",
    scope: "movies:play",
    args: { episodeId: v.id("episodes") },
    result: episode,
  }),
  query("movies.titles.nextEpisode", {
    summary: "Show the episode after this one, specials last, or null after the last",
    scope: "movies:read",
    args: { episodeId: v.id("episodes") },
    result: nullable(episode),
  }),
  query("movies.people.get", {
    summary: "Show a person and the titles you may see them in, newest first",
    scope: "movies:read",
    args: { personId: v.id("people") },
    result: personDetail,
  }),
  query("movies.people.search", {
    summary: "Search the cast and crew of the titles you may see by name",
    scope: "movies:read",
    args: { query: v.string(), limit: v.optional(v.number()) },
    result: v.array(personCard),
  }),
  mutation("movies.people.requestDetails", {
    summary: "Fetch a person's biography and dates when they are missing, at most every six hours",
    does: "adds",
    scope: "movies:read",
    args: { personId: v.id("people") },
    result: v.null(),
  }),
  mutation("movies.collections.create", {
    summary:
      "Create a collection of 1 to 200 titles in order, optionally using a member's artwork. Dry run checks the plan without writing",
    does: "adds",
    scope: "movies:edit",
    args: { ...curation, name: v.string(), titleIds: v.array(v.id("titles")) },
    result: collectionPlan,
  }),
  mutation("movies.collections.edit", {
    summary:
      "Curate a collection. Send the full titleIds in order to add, remove or move titles. Dry run checks the plan without writing",
    does: "edits",
    scope: "movies:edit",
    args: {
      ...curation,
      revision: v.string(),
      collectionId: v.id("collections"),
      name: v.optional(v.string()),
      titleIds: v.optional(v.array(v.id("titles"))),
    },
    result: collectionPlan,
  }),
  mutation("movies.collections.remove", {
    summary: "Delete a collection and keep all its titles",
    does: "deletes",
    scope: "movies:edit",
    args: {
      collectionId: v.id("collections"),
      revision: v.string(),
      dryRun: v.optional(v.boolean()),
    },
    result: collectionPlan,
  }),
  query("movies.collections.list", {
    summary: "List collections by name with the titles you may see in each",
    scope: "movies:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(collection),
  }),
  query("movies.collections.get", {
    summary: "Show a collection and the titles you may see in it",
    scope: "movies:read",
    args: { collectionId: v.id("collections") },
    result: collection,
  }),
  query("movies.collections.ofTitle", {
    summary:
      "Show the collection a title's page shows and the titles you may see in it, or null when it is in none you may see",
    scope: "movies:read",
    args: { titleId: v.id("titles") },
    result: nullable(collection),
  }),
  query("movies.playlists.list", {
    summary: "List your video playlists and those shared with you or the household",
    scope: "movies:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(playlist),
  }),
  query("movies.playlists.items", {
    summary: "List playlist entries in order, with inaccessible titles hidden",
    scope: "movies:read",
    args: { playlistId, paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(playlistEntry),
  }),
  query("movies.playlists.following", {
    summary: "Find playable videos after an entry, in playlist order",
    scope: "movies:read",
    args: { itemId, paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(v.object({ itemId, video })),
  }),
  mutation("movies.playlists.create", {
    summary: "Create a private video playlist",
    does: "adds",
    scope: "movies:edit",
    args: { name: v.string(), description: v.optional(v.string()) },
    result: v.object({ playlistId }),
  }),
  mutation("movies.playlists.update", {
    summary: "Rename a playlist or change its description, using empty text to clear it",
    does: "edits",
    scope: "movies:edit",
    args: { playlistId, name: v.optional(v.string()), description: v.optional(v.string()) },
    result: v.null(),
  }),
  mutation("movies.playlists.remove", {
    summary: "Delete your playlist and its entries without deleting videos",
    does: "deletes",
    scope: "movies:edit",
    args: { playlistId },
    result: v.null(),
  }),
  mutation("movies.playlists.add", {
    summary:
      "Append a movie or a whole show in episode order, optionally selecting one season or episode",
    does: "adds",
    scope: "movies:edit",
    args: {
      playlistId,
      titleId: v.id("titles"),
      seasonNumber: v.optional(v.number()),
      episodeId: v.optional(v.id("episodes")),
    },
    result: v.object({ added: v.number() }),
  }),
  mutation("movies.playlists.removeItem", {
    summary: "Remove one playlist entry",
    does: "edits",
    scope: "movies:edit",
    args: { playlistId, itemId },
    result: v.null(),
  }),
  mutation("movies.playlists.moveItem", {
    summary: "Move an entry after another entry or to the top when afterItemId is omitted",
    does: "edits",
    scope: "movies:edit",
    args: { playlistId, itemId, afterItemId: v.optional(itemId) },
    result: v.null(),
  }),
  query("movies.playlists.sharing", {
    summary: "Show your playlist's household and individual grants",
    scope: "movies:edit",
    args: { playlistId },
    result: v.object({
      household: v.boolean(),
      people: v.array(v.object({ userId: v.id("users"), role: playlistRole })),
    }),
  }),
  mutation("movies.playlists.share", {
    summary: "Give a viewer or collaborator access to your playlist",
    does: "edits",
    scope: "movies:edit",
    refusesKeys: true,
    args: { playlistId, userId: v.id("users"), role: playlistRole },
    result: v.null(),
  }),
  mutation("movies.playlists.unshare", {
    summary: "Revoke a person's playlist access or leave a playlist shared with you",
    does: "edits",
    scope: "movies:edit",
    refusesKeys: true,
    args: { playlistId, userId: v.id("users") },
    result: v.null(),
  }),
  mutation("movies.playlists.visibility", {
    summary: "Enable or disable household viewing without changing individual shares",
    does: "edits",
    scope: "movies:edit",
    refusesKeys: true,
    args: { playlistId, household: v.boolean() },
    result: v.null(),
  }),
  query("movies.myList.list", {
    summary: "List your list, most recently added first",
    scope: "movies:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(titleCard),
  }),
  mutation("movies.myList.add", {
    summary: "Add a title to your list",
    does: "adds",
    scope: "movies:play",
    args: { titleId: v.id("titles") },
    result: v.null(),
  }),
  mutation("movies.myList.remove", {
    summary: "Take a title off your list",
    does: "adds",
    scope: "movies:play",
    args: { titleId: v.id("titles") },
    result: v.null(),
  }),
  query("movies.history.continueWatching", {
    summary: "List what to resume and which episodes come next, most recent first",
    scope: "movies:read",
    args: {},
    result: v.array(continueWatchingItem),
  }),
  query("movies.history.list", {
    summary: "List your watch history, most recently played first",
    scope: "movies:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(historyEntry),
  }),
  query("movies.history.viewings", {
    summary:
      "List your viewings, newest first: each start of a movie or an episode and how long it played",
    scope: "movies:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(viewing),
  }),
  mutation("movies.history.markWatched", {
    summary: "Mark a movie, an episode, or a whole show watched",
    does: "adds",
    scope: "movies:play",
    args: watchTarget,
    result: v.null(),
  }),
  mutation("movies.history.markUnwatched", {
    summary: "Mark a movie, an episode, or a whole show unwatched",
    does: "adds",
    scope: "movies:play",
    args: watchTarget,
    result: v.null(),
  }),
  query("movies.extras.list", {
    summary:
      "List a title's local extras in playback order, including season extras. Editors also see hidden files",
    scope: "movies:read",
    args: {
      titleId: v.id("titles"),
      seasonNumber: v.optional(v.number()),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(
      v.object({
        fileId: v.id("mediaFiles"),
        seasonNumber: nullable(v.number()),
        title: v.string(),
        kind: extraKind,
        order: v.number(),
        hidden: v.boolean(),
        canEdit: v.boolean(),
      }),
    ),
  }),
  mutation("movies.extras.edit", {
    summary:
      "Change a local extra's title, kind, sort order or visibility without touching its file",
    scope: "movies:edit",
    does: "edits",
    args: {
      titleId: v.id("titles"),
      fileId: v.id("mediaFiles"),
      title: v.optional(v.string()),
      kind: v.optional(extraKind),
      order: v.optional(v.number()),
      hidden: v.optional(v.boolean()),
    },
    result: v.null(),
  }),
  mutation("movies.play.start", {
    summary:
      "Start a movie or episode, or play a local extra by fileId from movies.extras.list without saving progress",
    does: "adds",
    scope: "movies:play",
    args: {
      titleId: v.id("titles"),
      /** An episode of the show; omit for a movie, or for the episode the show's Play button starts. */
      episodeId: v.optional(v.id("episodes")),
      /** An extra from `movies.extras.list` or a version from `movies.titles.versions`; omit for the one you last played, else the best. */
      fileId: v.optional(v.id("mediaFiles")),
      /** What this device plays directly, preferred after the version you last played. */
      capabilities: v.optional(clientCapabilities),
    },
    result: v.object({
      titleId: v.id("titles"),
      episodeId: nullable(v.id("episodes")),
      episode: nullable(episode),
      file: mediaFile,
      recentPrevious: v.optional(v.boolean()),
      resumePositionMs: v.number(),
      /** This start's own playback id; its reports carry it with `startedAt`. */
      playbackId: v.string(),
      /** When this start happened; reports carry it, so an older start cannot drag progress back. */
      startedAt: v.number(),
      /** A personal `play` ticket for the file, naming this session; at most 6 hours. */
      ticket: v.string(),
      expiresAt: v.number(),
    }),
  }),
  mutation("movies.play.report", {
    summary:
      "Save your position in a file you started and how long it played, marking it watched at the end",
    does: "adds",
    scope: "movies:play",
    args: {
      fileId: v.id("mediaFiles"),
      positionMs: v.number(),
      durationMs: v.optional(v.number()),
      event: progressEvent,
      /** `playbackId` from the `movies.play.start` this playback came from. */
      playbackId: v.string(),
      /** `startedAt` from the same start. */
      startedAt: v.number(),
      /** What this start's viewing history records; omitted, the report records no viewing. */
      viewing: v.optional(
        v.object({
          /** How long the picture played since the start: pauses, stalls, and seeks add nothing. */
          watchedMs: v.number(),
          /** Whether playback follows a group session now. */
          session: v.boolean(),
          /** The device's offset from UTC now, in minutes. */
          utcOffsetMinutes: v.number(),
        }),
      ),
    },
    result: progressReceipt,
  }),
  mutation("movies.play.reportOffline", {
    summary:
      "Save progress made playing a download offline and how long it played; newer progress elsewhere wins",
    does: "adds",
    scope: "movies:play",
    args: {
      fileId: v.id("mediaFiles"),
      positionMs: v.number(),
      durationMs: v.number(),
      /** When the device played to `positionMs`, by its clock. */
      playedAt: v.number(),
      /**
       * How far the server's clock runs ahead of the device's, in whole milliseconds, as the device
       * measured it on a round trip to `core.server.time`; `playedAt` and the viewing's start move
       * by it.
       */
      clockOffsetMs: v.optional(v.number()),
      /**
       * The device's clock as it sent this, from app builds that send no `clockOffsetMs`: the
       * server takes the time since then for the device's skew.
       */
      sentAt: v.optional(v.number()),
      /** The offline viewing this progress belongs to; omitted, the report records no viewing. */
      viewing: v.optional(
        v.object({
          /** When the viewing started, by the device's clock: the same viewing sends the same. */
          startedAt: v.number(),
          /** Where the viewing started. */
          fromPositionMs: v.number(),
          /** How long the picture played by `playedAt`: pauses, stalls, and seeks add nothing. */
          watchedMs: v.number(),
          /** The device's offset from UTC as it played, in minutes. */
          utcOffsetMinutes: v.number(),
        }),
      ),
    },
    result: progressReceipt,
  }),
  query("movies.segments.canEdit", {
    summary: "Check whether you can edit segments for a movie or show",
    scope: "movies:read",
    args: { titleId: v.id("titles") },
    result: v.boolean(),
  }),
  query("movies.segments.get", {
    summary: "Inspect one file's segments and revision, including suppressed intervals for editors",
    scope: "movies:read",
    args: { fileId: v.id("mediaFiles") },
    result: v.object(segmentDetails),
  }),
  query("movies.segments.season", {
    summary: "Audit segments by episode and file in a season you may edit",
    scope: "movies:edit",
    args: {
      titleId: v.id("titles"),
      seasonNumber: v.number(),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(
      v.object({
        episodeId: v.id("episodes"),
        episodeNumber: v.number(),
        name: v.string(),
        files: v.array(v.object({ ...segmentDetails, versionName: nullable(v.string()) })),
      }),
    ),
  }),
  mutation("movies.segments.edit", {
    summary:
      "Replace a file's manual segments and suppressed intervals at the revision from get or season. Set seed to match a manual intro across the season",
    does: "edits",
    scope: "movies:edit",
    args: {
      fileId: v.id("mediaFiles"),
      revision: v.number(),
      segments: v.array(manualSegment),
      suppressed: suppressedIntervals,
      seed: v.optional(v.boolean()),
    },
    result: v.null(),
  }),
  mutation("movies.metadata.match", {
    summary: "Match a title to a TMDB entry, which rescans then keep",
    does: "edits",
    scope: "movies:edit",
    args: { titleId: v.id("titles"), provider: v.literal("tmdb"), providerId: v.string() },
    result: v.object({ jobId: v.id("jobs") }),
  }),
  mutation("movies.metadata.refresh", {
    summary: "Fetch a title's details again from its current match",
    does: "edits",
    scope: "movies:edit",
    args: { titleId: v.id("titles") },
    result: v.object({ jobId: v.id("jobs") }),
  }),
  mutation("movies.metadata.edit", {
    summary: "Set or clear your edits to a title's name, sort name, year, overview, or rating",
    does: "edits",
    scope: "movies:edit",
    args: {
      titleId: v.id("titles"),
      set: v.optional(metadataOverrides),
      clear: v.optional(v.array(metadataField)),
    },
    result: v.null(),
  }),
  query("movies.imports.list", {
    summary: "List Jellyfin and Plex imports, newest first, with their phase and what they wrote",
    scope: "movies:edit",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(importRun),
  }),
  query("movies.imports.get", {
    summary: "Show one Jellyfin or Plex import, its job, and what it wrote",
    scope: "movies:edit",
    args: { importId: v.id("imports") },
    result: importRun,
  }),
  mutation("movies.imports.cancel", {
    summary: "Stop a Jellyfin or Plex import, as an owner or an admin; what it already wrote stays",
    does: "edits",
    scope: "movies:edit",
    args: {
      importId: v.id("imports"),
      /** The job's `attempt` as the import showed it; a later attempt answers movedOn. */
      attempt: v.number(),
    },
    result: canceled,
  }),
  query("movies.files.subtitles", {
    summary:
      "List a movie or episode file's downloaded and sidecar subtitles, how each is timed, and whether you may edit them",
    scope: "movies:read",
    args: { fileId: v.id("mediaFiles") },
    result: v.object({
      canEdit: v.boolean(),
      tracks: v.array(
        v.object({
          id: v.string(),
          providerId: v.number(),
          language: v.string(),
          title: v.string(),
          hearingImpaired: v.boolean(),
          /** OpenSubtitles knows it as made for this very file, by the file's hash. */
          exact: v.optional(v.boolean()),
          timing: nullable(subtitleTiming),
        }),
      ),
      /** The subtitle files beside the video. */
      sidecars: v.array(
        v.object({
          id: v.string(),
          fileName: v.string(),
          language: nullable(v.string()),
          timing: nullable(subtitleTiming),
        }),
      ),
    }),
  }),
  query("movies.files.list", {
    summary:
      "List a library's files by path with their quality, size, match, and whether they are missing",
    scope: "movies:edit",
    args: {
      libraryId: v.id("libraries"),
      /** `all` when omitted; `missing` orders by when each went missing. */
      filter: v.optional(libraryFileFilter),
      paginationOpts: paginationOptsValidator,
    },
    result: paginationResultValidator(libraryFile),
  }),
  query("movies.files.summary", {
    summary:
      "Count a library's missing files, since when the oldest is missing, and its unmatched titles",
    scope: "movies:edit",
    args: { libraryId: v.id("libraries") },
    result: v.object({
      /** Null for an editor whose restrictions hide titles: the totals count every title. */
      missing: nullable(v.number()),
      /** When the file missing longest went missing; null when none is, or as `missing` is. */
      missingSince: nullable(v.number()),
      /** Null as `missing` is. */
      unmatched: nullable(v.number()),
    }),
  }),
] as const satisfies ReadonlyArray<Command>;
