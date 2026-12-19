import { dynamicRangeOf, playsDirectly } from "@lar-media/contracts/direct-play";
import type { DirectPlayFile } from "@lar-media/contracts/direct-play";
import { visibleSegment } from "@lar-media/contracts/segments";

import type { Handlers as HistoryHandlers } from "../../commands/movies/history";
import type { Handlers as PlayHandlers } from "../../commands/movies/play";
import type { Handlers as PlaybackHandlers } from "../../commands/movies/playback";
import type { Handlers as TitleHandlers } from "../../commands/movies/titles";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { CREDIT_LIMIT, creditsOf } from "./credits";
import { DOCUMENT_BYTES } from "./fit";
import { readsOf } from "./reads";
import type { Reads } from "./reads";
import { currentManifest } from "./trickplayState";

type Result<H> = H extends (...args: never) => infer Answer ? Awaited<Answer> : never;

/** A title in a row or a list, as the movies commands answer it. */
export type TitleCard = Result<TitleHandlers["search"]>[number];

/** A title's page, as `movies.titles.get` answers it. */
export type TitleDetail = Result<TitleHandlers["get"]>;

/** What anyone who may see a title may see of it, on a member's page and a guest's alike. */
export type TitleFacts = Omit<Result<PlaybackHandlers["get"]>, "episode" | "versions">;

/** What anyone who may see an episode may see of it, without anyone's progress. */
export type EpisodeFacts = Result<PlaybackHandlers["episodes"]>["page"][number];

/** An episode with the caller's progress through it. */
export type Episode = NonNullable<Result<TitleHandlers["nextEpisode"]>>;

/** A version of a movie or an episode to choose. */
export type MediaVersion = Result<TitleHandlers["versions"]>[number];

/** What Home's billboard shows of its featured title beyond its card. */
export type FeaturedDetail = NonNullable<Result<TitleHandlers["home"]>["featuredDetail"]>;

/** A file on disk as a player sees it, without its path. */
export type MediaFile = TitleDetail["files"][number];

/** A person's progress through one item. */
export type Progress = NonNullable<TitleDetail["progress"]>;

/** One credit with its person's name and photo. */
export type Credit = TitleDetail["cast"][number];

/** One item of continue watching. */
export type ContinueItem = Result<HistoryHandlers["continueWatching"]>[number];

/** What a device plays directly, as `movies.play.start` receives it. */
export type Capabilities = NonNullable<Parameters<PlayHandlers["start"]>[1]["capabilities"]>;

/** The minimum viewer age a title asks for: an admin's over the scanned one; null is unrated. */
export const ageRatingOf = (title: Doc<"titles">): number | null =>
  title.overrides?.ageRating ?? title.ageRating;

/** A title's overview, an admin's over the scanned one. */
export const overviewOf = (title: Doc<"titles">): string | null =>
  title.overrides?.overview ?? title.overview;

/** A title in a row, with an admin's edits applied. */
export const presentTitleCard = (title: Doc<"titles">): TitleCard => ({
  id: title._id,
  kind: title.kind,
  name: title.overrides?.name ?? title.name,
  year: title.overrides?.year ?? title.year,
  certification: title.overrides?.certification ?? title.certification,
  ageRating: ageRatingOf(title),
  runtimeMs: title.runtimeMs,
  genres: title.genres,
  artwork: title.artwork,
  available: title.presentFileCount > 0,
  addedAt: title.addedAt,
});

const extraLabel = (file: Doc<"mediaFiles">) =>
  file.extra ? { extraTitle: file.extra.title } : {};

/** A file on disk without its path. */
export const presentMediaFile = (file: Doc<"mediaFiles">): MediaFile => ({
  id: file._id,
  titleId: file.titleId,
  episodeId: file.episodeId,
  ...extraLabel(file),
  versionName: file.versionName,
  sizeBytes: file.sizeBytes,
  probe: file.probe,
  segments: file.segments?.filter(visibleSegment) ?? [],
  externalSubtitles: file.externalSubtitles,
  hdr: file.hdr,
  trickplay: currentManifest(file),
});

const defaultAudio = (file: Doc<"mediaFiles">) =>
  file.probe.audio.find((track) => track.default) ?? file.probe.audio[0];

/** A video stream's Dolby Vision record, RPU flag, and stated colour, the ones it has. */
const dolbyVisionOf = (
  video: Doc<"mediaFiles">["probe"]["video"][number] | undefined,
): Pick<MediaVersion, "dolbyVision" | "dolbyVisionRpu" | "videoColour"> => {
  const fields: {
    -readonly [Key in "dolbyVision" | "dolbyVisionRpu" | "videoColour"]?: MediaVersion[Key];
  } = {};

  if (video?.dolbyVision !== undefined) fields.dolbyVision = video.dolbyVision;

  if (video?.dolbyVisionRpu !== undefined) fields.dolbyVisionRpu = video.dolbyVisionRpu;

  if (video?.colour !== undefined) {
    fields.videoColour =
      video.colour.transfer === undefined ? {} : { transfer: video.colour.transfer };
  }

  return fields;
};

/** A file on disk as a version to choose, `lastPlayed` when the caller's progress names it. */
export const presentVersion = (
  file: Doc<"mediaFiles">,
  lastPlayedId: Id<"mediaFiles"> | null,
): MediaVersion => {
  const video = file.probe.video[0];
  const audio = defaultAudio(file);

  return {
    id: file._id,
    versionName: file.versionName,
    width: video?.width ?? null,
    height: video?.height ?? null,
    hdr: video?.hdr ?? "none",
    videoCodec: video?.codec ?? null,
    videoProfile: video?.profile ?? null,
    videoLevel: video?.level ?? null,
    videoBitDepth: video?.bitDepth ?? null,
    ...dolbyVisionOf(video),
    audioCodec: audio?.codec ?? null,
    audioChannels: audio?.channels ?? null,
    audioTracks: file.probe.audio.length,
    container: file.probe.container,
    sizeBytes: file.sizeBytes,
    durationMs: file.probe.durationMs,
    lastPlayed: file._id === lastPlayedId,
  };
};

/** A person's progress through one item. */
export const presentProgress = (row: Doc<"watchProgress">): Progress => ({
  positionMs: row.positionMs,
  durationMs: row.durationMs,
  watched: row.watched,
  updatedAt: row.updatedAt,
});

/** An episode as a row names it, without credits or anyone's progress. */
const presentEpisodeCard = (episode: Doc<"episodes">): Omit<Episode, "progress"> => ({
  id: episode._id,
  titleId: episode.titleId,
  seasonId: episode.seasonId,
  seasonNumber: episode.seasonNumber,
  episodeNumber: episode.episodeNumber,
  name: episode.name,
  overview: episode.overview,
  airDate: episode.airDate,
  runtimeMs: episode.runtimeMs,
  still: episode.still,
  rating: episode.rating?.value ?? null,
  externalIds: episode.externalIds,
  available: episode.presentFileCount > 0,
});

/** An episode with the caller's progress through it. */
export const presentEpisode = (
  episode: Doc<"episodes">,
  watch: Doc<"watchProgress"> | null,
): Episode => ({
  ...presentEpisodeCard(episode),
  progress: watch === null ? null : presentProgress(watch),
});

/**
 * Each group of credits with its people's names and photos, reading each person once across all
 * groups. People removed meanwhile are left out.
 */
export const presentCreditGroups = async (
  db: DatabaseReader,
  groups: ReadonlyArray<ReadonlyArray<Doc<"credits">>>,
): Promise<ReadonlyArray<ReadonlyArray<Credit>>> => {
  const ids = [...new Set(groups.flat().map((row) => row.personId))];
  const found = await Promise.all(ids.map(async (personId) => db.get(personId)));
  const people = new Map(ids.map((personId, index) => [personId, found[index] ?? null]));

  return groups.map((rows) =>
    rows.flatMap((row) => {
      const person = people.get(row.personId) ?? null;

      return person === null
        ? []
        : [
            {
              personId: person._id,
              name: person.name,
              kind: row.kind,
              role: row.role,
              profile: person.profile,
              order: row.order,
            },
          ];
    }),
  );
};

const CAST_LIMIT = 20;

const CREW_LIMIT = 20;

const CREW_ORDER = ["creator", "director", "writer", "producer", "composer"] as const;

const EPISODE_CREDIT_LIMIT = 12;

const SEASONS_MAX = 200;

const NO_RATINGS = { tmdb: null, imdb: null, rottenTomatoes: null, metacritic: null };

/**
 * Most episodes one page of a season holds: each reads up to 12 credits and their people, and a
 * member's page also each one's progress, so a page stays far inside one call's reads.
 */
export const EPISODE_PAGE_MAX = 32;

/** What {@link seasonsOf} reads at most: one range of up to `SEASONS_MAX` seasons. */
export const SEASONS_OF: Reads = readsOf(1, SEASONS_MAX, SEASONS_MAX * DOCUMENT_BYTES.seasons);

/** A title's seasons in order, up to `SEASONS_MAX`. */
export const seasonsOf = (
  db: DatabaseReader,
  titleId: Id<"titles">,
): Promise<ReadonlyArray<Doc<"seasons">>> =>
  db
    .query("seasons")
    .withIndex("by_title_number", (q) => q.eq("titleId", titleId))
    .take(SEASONS_MAX);

/** A season as a title's facts and `movies.playback.seasons` list it. */
export const presentSeason = (season: Doc<"seasons">): TitleFacts["seasons"][number] => ({
  id: season._id,
  seasonNumber: season.seasonNumber,
  name: season.name,
  poster: season.poster,
  episodeCount: season.episodeCount,
  externalIds: season.externalIds,
});

/**
 * What anyone who may see `title` may see of it: its card, its metadata, its billed cast and crew
 * with their photos, and its seasons. A member's page and a guest's both read it here; the caller
 * has decided that the caller may see `title`.
 */
export const presentTitleFacts = async (
  db: DatabaseReader,
  title: Doc<"titles">,
): Promise<TitleFacts> => {
  const [seasons, rows] = await Promise.all([
    seasonsOf(db, title._id),
    creditsOf(db, title._id, null, CREDIT_LIMIT),
  ]);

  const castRows = rows.filter((row) => row.kind === "actor").slice(0, CAST_LIMIT);

  const crewRows = CREW_ORDER.flatMap((kind) => rows.filter((row) => row.kind === kind)).slice(
    0,
    CREW_LIMIT,
  );

  const [cast = [], crew = []] = await presentCreditGroups(db, [castRows, crewRows]);

  return {
    ...presentTitleCard(title),
    overview: overviewOf(title),
    tagline: title.tagline,
    externalIds: title.externalIds,
    originalName: title.originalName ?? null,
    releaseDate: title.releaseDate ?? null,
    status: title.status ?? null,
    originalLanguage: title.originalLanguage ?? null,
    studios: title.studios ?? [],
    countries: title.countries ?? [],
    ratings: title.ratings ?? NO_RATINGS,
    trailer: title.trailer ?? null,
    cast: [...cast],
    crew: [...crew],
    seasons: seasons.map(presentSeason),
  };
};

/**
 * What anyone who may see `episodes` may see of each, in order, with up to 12 credits each: a
 * member's season list and a guest's both read it here. The caller has decided that the caller may
 * see every one of them; all of them belong to `titleId`.
 */
export const presentEpisodeFacts = async (
  db: DatabaseReader,
  titleId: Id<"titles">,
  episodes: ReadonlyArray<Doc<"episodes">>,
): Promise<ReadonlyArray<EpisodeFacts>> => {
  const rows = await Promise.all(
    episodes.map(async (episode) => creditsOf(db, titleId, episode._id, EPISODE_CREDIT_LIMIT)),
  );

  const credits = await presentCreditGroups(db, rows);

  return episodes.map((episode, index) => ({
    ...presentEpisodeCard(episode),
    credits: [...(credits[index] ?? [])],
  }));
};

const primaryVideo = (file: Doc<"mediaFiles">) => file.probe.video[0];

const byQuality = (left: Doc<"mediaFiles">, right: Doc<"mediaFiles">): number =>
  (primaryVideo(right)?.height ?? 0) - (primaryVideo(left)?.height ?? 0) ||
  Number(right.hdr) - Number(left.hdr) ||
  (right.probe.bitRate ?? 0) - (left.probe.bitRate ?? 0) ||
  right.sizeBytes - left.sizeBytes ||
  left._creationTime - right._creationTime;

/** The files of `files` on disk that play `episodeId` (null for a movie), best quality first. */
const onDiskBestFirst = (
  files: ReadonlyArray<Doc<"mediaFiles">>,
  episodeId: Id<"episodes"> | null,
): ReadonlyArray<Doc<"mediaFiles">> =>
  files.filter((file) => !file.missing && file.episodeId === episodeId).toSorted(byQuality);

const FILES_PER_ITEM_MAX = 100;

/** What {@link filesOnDisk} reads at most: one range of up to `FILES_PER_ITEM_MAX` files. */
export const FILES_ON_DISK: Reads = readsOf(
  1,
  FILES_PER_ITEM_MAX,
  FILES_PER_ITEM_MAX * DOCUMENT_BYTES.mediaFiles,
);

/** A movie's (`episode` null) or an episode's files on disk, best quality first. */
export const filesOnDisk = async (
  db: DatabaseReader,
  title: Doc<"titles">,
  episode: Doc<"episodes"> | null,
): Promise<ReadonlyArray<Doc<"mediaFiles">>> => {
  const files =
    episode === null
      ? await db
          .query("mediaFiles")
          .withIndex("by_title_extra", (q) =>
            q
              .eq("titleId", title._id)
              .eq("episodeId", null)
              .eq("missing", false)
              .eq("extra.order", undefined),
          )
          .take(FILES_PER_ITEM_MAX)
      : await db
          .query("mediaFiles")
          .withIndex("by_episode", (q) => q.eq("episodeId", episode._id))
          .take(FILES_PER_ITEM_MAX);

  return onDiskBestFirst(files, episode?._id ?? null);
};

const directPlayFile = (file: Doc<"mediaFiles">): DirectPlayFile => {
  const video = primaryVideo(file);
  const audio = defaultAudio(file);

  return {
    container: file.probe.container,
    video:
      video === undefined
        ? undefined
        : {
            codec: video.codec,
            profile: video.profile ?? undefined,
            level: video.level,
            bitDepth: video.bitDepth ?? 8,
            width: video.width,
            height: video.height,
            dynamicRange: dynamicRangeOf(video.hdr),
            dolbyVision: video.dolbyVision,
            dolbyVisionRpu: video.dolbyVisionRpu,
            colour: video.colour,
          },
    audio: audio === undefined ? undefined : { codec: audio.codec, channels: audio.channels },
  };
};

/** What picks a file when none is asked for, after the one the caller last played. */
export interface FilePreference {
  /** The file the caller's progress names, preferred while it is on disk. */
  readonly lastPlayed: Id<"mediaFiles"> | null;
  /** The device, whose best direct-play file comes next; null skips that step. */
  readonly client: Capabilities | null;
}

/**
 * The file that plays a movie (`episode` null) or an episode: the one asked for, else the one
 * last played while it is on disk, else the best the device plays directly, else the best
 * quality. A file of another title or episode, or one a scan marked missing, fails `not_found`;
 * a title with no file on disk fails `conflict`.
 */
export const choosePlayableFile = async (
  db: DatabaseReader,
  title: Doc<"titles">,
  episode: Doc<"episodes"> | null,
  file: Doc<"mediaFiles"> | null,
  preference: FilePreference,
): Promise<Doc<"mediaFiles">> => {
  if (file !== null) {
    return file.missing ||
      file.extra !== undefined ||
      file.titleId !== title._id ||
      file.episodeId !== (episode?._id ?? null)
      ? fail("not_found", "No such file for this title")
      : file;
  }

  const files = await filesOnDisk(db, title, episode);
  const { client, lastPlayed } = preference;

  const chosen =
    files.find((candidate) => candidate._id === lastPlayed) ??
    (client === null
      ? undefined
      : files.find((candidate) => playsDirectly(client, directPlayFile(candidate)))) ??
    files[0];

  return chosen ?? fail("conflict", "This title's files are missing from disk");
};
