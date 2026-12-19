import { openingSeason } from "@lar-media/contracts/opening-season";

import type { Doc, Id } from "../_generated/dataModel";
import { fail } from "../core/lib/errors";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import type { BudgetedViewer } from "./access";
import { presentEpisode, presentProgress, presentTitleCard } from "./present";
import type { ContinueItem, Episode } from "./present";
import { EPISODE_GET, TITLE_GET, episodesOf, plus, queryOf, settleRead, times } from "./reads";
import { insertProgress, insertWatchMark, patchProgress, patchWatchMark } from "./write";
import type { ReadBudget, Reads } from "./reads";

const WATCHED_FRACTION = 0.9;

/** Final credits or protected scenes take precedence over the fallback percentage. */
export const reachedEnd = (
  positionMs: number,
  durationMs: number,
  watchedAtMs?: number,
): boolean =>
  watchedAtMs === undefined
    ? durationMs > 0 && positionMs >= durationMs * WATCHED_FRACTION
    : positionMs >= watchedAtMs;

/**
 * Whether a progress row counts as finished: played to the end, or marked watched without a
 * position in progress. A rewatch in progress is not finished, so it shows up to resume.
 */
export const isFinished = (row: Doc<"watchProgress">): boolean =>
  row.finished ??
  (reachedEnd(row.positionMs, row.durationMs) || (row.watched && row.positionMs <= 0));

/** Loads a person's progress through a movie (`episodeId` null) or an episode. */
export const findProgress = (
  db: DatabaseReader,
  userId: Id<"users">,
  titleId: Id<"titles">,
  episodeId: Id<"episodes"> | null,
): Promise<Doc<"watchProgress"> | null> =>
  db
    .query("watchProgress")
    .withIndex("by_user_item", (q) =>
      q.eq("userId", userId).eq("titleId", titleId).eq("episodeId", episodeId),
    )
    .unique();

/** An episode with the person's progress through it, read here. */
export const presentEpisodeFor = async (
  db: DatabaseReader,
  userId: Id<"users">,
  episode: Doc<"episodes">,
): Promise<Episode> =>
  presentEpisode(episode, await findProgress(db, userId, episode.titleId, episode._id));

/**
 * The playback a report comes from: the id `movies.play.start` gave that one start, and when it
 * ran. Each start is its own playback, so two tabs of one sign-in or a title opened again are two
 * playbacks.
 */
export interface PlayOrigin {
  readonly playId: string;
  readonly startedAt: number;
}

/** A progress write from a playback report, an offline report, or a manual mark. */
export interface ProgressWrite {
  readonly userId: Id<"users">;
  readonly titleId: Id<"titles">;
  readonly episodeId: Id<"episodes"> | null;
  readonly fileId: Id<"mediaFiles"> | null;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly watched: boolean;
  readonly playedAt: number;
  /** The cutoff when applying a position from a source with its own watched marks. */
  readonly watchedAtMs?: number | undefined;
  /** Only actual playbacks establish that an episode was recently completed. */
  readonly playback?: true;
  /** The playback reporting, or null for a mark or an offline report. */
  readonly origin: PlayOrigin | null;
}

/** Whether a write applied, and whether the item counts as watched after it. */
export interface ProgressReceipt {
  readonly applied: boolean;
  readonly watched: boolean;
}

/**
 * Writes a person's progress through one item. A report from another playback that started before
 * the one that last reported is stale and ignored, even on the same sign-in, so an old tab or an
 * earlier start cannot drag a newer one's position back. Watched stays set until the person marks
 * the item unwatched.
 */
export const writeProgress = async (
  ctx: Pick<MutationCtx, "db">,
  write: ProgressWrite,
): Promise<ProgressReceipt> => {
  const existing = await findProgress(ctx.db, write.userId, write.titleId, write.episodeId);
  const { origin } = write;

  const stale =
    origin !== null &&
    existing?.playId !== undefined &&
    existing.playId !== origin.playId &&
    (existing.playStartedAt ?? 0) > origin.startedAt;

  if (stale) return { applied: false, watched: existing.watched };

  const watched = write.watched || existing?.watched === true;

  const finished =
    (watched && write.positionMs === 0) ||
    (write.playback === true
      ? write.watched
      : reachedEnd(write.positionMs, write.durationMs, write.watchedAtMs));

  const completion =
    write.playback === true && write.watched ? { completedAt: write.playedAt } : {};

  const fields = {
    ...completion,
    finished,
    fileId: write.fileId ?? existing?.fileId ?? null,
    positionMs: write.positionMs,
    durationMs: write.durationMs,
    watched,
    updatedAt: Date.now(),
    lastPlayedAt: write.playedAt,
  };

  const owned =
    origin === null
      ? fields
      : { ...fields, playId: origin.playId, playStartedAt: origin.startedAt };

  if (existing === null) {
    await insertProgress(ctx.db, {
      userId: write.userId,
      titleId: write.titleId,
      episodeId: write.episodeId,
      ...owned,
    });
  } else {
    await patchProgress(ctx.db, existing._id, owned);
  }

  return { applied: true, watched };
};

const watchMarkOf = (db: DatabaseReader, userId: Id<"users">, titleId: Id<"titles">) =>
  db
    .query("watchMarks")
    .withIndex("by_user_title", (q) => q.eq("userId", userId).eq("titleId", titleId))
    .unique();

/** The generation of a person's history of one title: 0 until it first changes. */
export const watchGeneration = async (
  db: DatabaseReader,
  userId: Id<"users">,
  titleId: Id<"titles">,
): Promise<number> => (await watchMarkOf(db, userId, titleId))?.generation ?? 0;

/**
 * Moves the generation of a person's history of one title, for every mark and progress report,
 * and answers the new one. A scheduled page of an older change then writes nothing. A mark of the
 * whole title passes `markedAt`, its time, which an import defers to.
 */
export const nextWatchGeneration = async (
  ctx: Pick<MutationCtx, "db">,
  userId: Id<"users">,
  titleId: Id<"titles">,
  markedAt?: number,
): Promise<number> => {
  const mark = await watchMarkOf(ctx.db, userId, titleId);
  const generation = (mark?.generation ?? 0) + 1;
  const marked = markedAt === undefined ? {} : { markedAt };

  if (mark === null) await insertWatchMark(ctx.db, { userId, titleId, generation, ...marked });
  else await patchWatchMark(ctx.db, mark._id, { generation, ...marked });

  return generation;
};

/** When the person last marked the whole title, or null when they never did. */
export const wholeTitleMarkedAt = async (
  db: DatabaseReader,
  userId: Id<"users">,
  titleId: Id<"titles">,
): Promise<number | null> => (await watchMarkOf(db, userId, titleId))?.markedAt ?? null;

const RECENT_MS = 48 * 60 * 60 * 1000;

/** Recaps refer to the preceding regular episode, even across a season boundary. */
export const recentPrevious = async (
  db: DatabaseReader,
  userId: Id<"users">,
  episode: Doc<"episodes"> | null,
  now: number,
): Promise<boolean> => {
  if (episode === null || episode.seasonNumber === 0) return false;

  const previous =
    episode.episodeNumber > 1
      ? await db
          .query("episodes")
          .withIndex("by_title_order", (q) =>
            q
              .eq("titleId", episode.titleId)
              .eq("seasonNumber", episode.seasonNumber)
              .eq("episodeNumber", episode.episodeNumber - 1),
          )
          .first()
      : await db
          .query("episodes")
          .withIndex("by_title_order", (q) =>
            q.eq("titleId", episode.titleId).eq("seasonNumber", episode.seasonNumber - 1),
          )
          .order("desc")
          .first();

  if (previous === null || previous.seasonNumber === 0) return false;

  const progress = await findProgress(db, userId, episode.titleId, previous._id);

  return progress?.completedAt !== undefined && progress.completedAt >= now - RECENT_MS;
};

/** The episode after `episode` in season and episode order, specials (season 0) last. */
export const nextEpisodeAfter = async (
  db: DatabaseReader,
  episode: Doc<"episodes">,
): Promise<Doc<"episodes"> | null> => {
  const sameSeason = await db
    .query("episodes")
    .withIndex("by_title_order", (q) =>
      q
        .eq("titleId", episode.titleId)
        .eq("seasonNumber", episode.seasonNumber)
        .gt("episodeNumber", episode.episodeNumber),
    )
    .first();

  if (sameSeason !== null || episode.seasonNumber === 0) return sameSeason;

  const laterSeason = await db
    .query("episodes")
    .withIndex("by_title_order", (q) =>
      q.eq("titleId", episode.titleId).gt("seasonNumber", episode.seasonNumber),
    )
    .first();

  return (
    laterSeason ??
    db
      .query("episodes")
      .withIndex("by_title_order", (q) => q.eq("titleId", episode.titleId).eq("seasonNumber", 0))
      .first()
  );
};

const firstEpisode = async (
  db: DatabaseReader,
  titleId: Id<"titles">,
): Promise<Doc<"episodes"> | null> => {
  const regular = await db
    .query("episodes")
    .withIndex("by_title_order", (q) => q.eq("titleId", titleId).gte("seasonNumber", 1))
    .first();

  return (
    regular ??
    db
      .query("episodes")
      .withIndex("by_title_order", (q) => q.eq("titleId", titleId))
      .first()
  );
};

const MAX_SKIPPED_EPISODES = 100;

/** A point in a show's episode order that a scan for the next unwatched episode starts past. */
type ScanStart = Pick<Doc<"episodes">, "titleId" | "seasonNumber" | "episodeNumber">;

/** Before a show's first regular episode: any special counts as here. */
const regularStart = (titleId: Id<"titles">): ScanStart => ({
  titleId,
  seasonNumber: 0,
  episodeNumber: 0,
});

/**
 * Up to `count` regular episodes past `episode` in season and episode order. Specials (season 0)
 * sit outside that order, so past one come the regular episodes from the first.
 */
const followingEpisodes = async (
  db: DatabaseReader,
  episode: ScanStart,
  count: number,
): Promise<ReadonlyArray<Doc<"episodes">>> => {
  const sameSeason =
    episode.seasonNumber === 0
      ? []
      : await db
          .query("episodes")
          .withIndex("by_title_order", (q) =>
            q
              .eq("titleId", episode.titleId)
              .eq("seasonNumber", episode.seasonNumber)
              .gt("episodeNumber", episode.episodeNumber),
          )
          .take(count);

  if (sameSeason.length >= count) return sameSeason;

  const later = await db
    .query("episodes")
    .withIndex("by_title_order", (q) =>
      q.eq("titleId", episode.titleId).gt("seasonNumber", episode.seasonNumber),
    )
    .take(count - sameSeason.length);

  return [...sameSeason, ...later];
};

/** Charges a read to a budget, or always allows it when the reads are bounded otherwise. */
type Charge = (cost: Reads) => boolean;

const UNBOUNDED: Charge = () => true;

/** Settles a charged read on the documents it returned. */
type Settle = (reserved: Reads, read: ReadonlyArray<Doc<"episodes">>) => void;

const NO_SETTLE: Settle = () => undefined;

interface Unwatched {
  readonly episode: Doc<"episodes"> | null;
  readonly examined: number;
  /** The budget could not pay for every lookup the scan needed. */
  readonly spent: boolean;
}

const firstUnwatched = async (
  db: DatabaseReader,
  userId: Id<"users">,
  episodes: ReadonlyArray<Doc<"episodes">>,
  index: number,
  charge: Charge,
): Promise<Unwatched> => {
  const next = episodes[index];

  if (next === undefined) return { episode: null, examined: index, spent: false };

  if (!charge(queryOf(1))) return { episode: null, examined: index, spent: true };

  const progress = await findProgress(db, userId, next.titleId, next._id);

  return progress?.watched === true
    ? firstUnwatched(db, userId, episodes, index + 1, charge)
    : { episode: next, examined: index + 1, spent: false };
};

const SCAN_BATCH = 10;

/**
 * The first episode after `episode` the person has not watched, past at most
 * `MAX_SKIPPED_EPISODES` watched ones. Each episode query and progress lookup is charged first.
 */
const scanUnwatched = async (
  db: DatabaseReader,
  userId: Id<"users">,
  episode: ScanStart,
  charge: Charge,
  settle: Settle = NO_SETTLE,
): Promise<Doc<"episodes"> | null> => {
  const step = async (after: ScanStart, left: number): Promise<Doc<"episodes"> | null> => {
    const wanted = Math.min(left, SCAN_BATCH);
    const reserved = episodesOf(wanted, 2);

    if (!charge(reserved)) return null;

    const batch = await followingEpisodes(db, after, wanted);

    settle(reserved, batch);
    const found = await firstUnwatched(db, userId, batch, 0, charge);

    if (found.episode !== null || found.spent) return found.episode;

    if (batch.length < wanted || found.examined >= left) return null;

    const last = batch.at(-1);

    return last === undefined ? null : step(last, left - found.examined);
  };

  return step(episode, MAX_SKIPPED_EPISODES + 1);
};

const latestShowProgress = async (
  db: DatabaseReader,
  userId: Id<"users">,
  titleId: Id<"titles">,
): Promise<Doc<"watchProgress"> | null> => {
  const latest = await db
    .query("watchProgress")
    .withIndex("by_user_title_played", (q) => q.eq("userId", userId).eq("titleId", titleId))
    .order("desc")
    .first();

  return latest?.episodeId === null ? null : latest;
};

/**
 * The episode a show's Play button starts: the one in progress, else the first unwatched one after
 * the last finished one, else the first unwatched one from the start, else the first. Null only
 * when the show has no episodes.
 */
export const upNextEpisode = async (
  db: DatabaseReader,
  userId: Id<"users">,
  titleId: Id<"titles">,
): Promise<Doc<"episodes"> | null> => {
  const latest = await latestShowProgress(db, userId, titleId);

  const episode =
    latest === null || latest.episodeId === null ? null : await db.get(latest.episodeId);

  if (latest === null || episode === null) return firstEpisode(db, titleId);

  if (!isFinished(latest)) return episode;

  return (
    (await scanUnwatched(db, userId, episode, UNBOUNDED)) ??
    (await scanUnwatched(db, userId, regularStart(titleId), UNBOUNDED)) ??
    firstEpisode(db, titleId)
  );
};

/**
 * The episode a start of `title` plays: none for a movie, the episode `episodeId` names, or else
 * the one the show's Play button starts, null only for a show with no episodes. An episode of
 * another show fails `not_found`.
 */
export const resolveEpisode = async (
  db: DatabaseReader,
  userId: Id<"users">,
  title: Doc<"titles">,
  episodeId: Id<"episodes"> | undefined,
): Promise<Doc<"episodes"> | null> => {
  if (title.kind === "movie") return null;

  if (episodeId === undefined) return upNextEpisode(db, userId, title._id);

  const episode = await db.get(episodeId);

  return episode?.titleId === title._id ? episode : fail("not_found", "No such episode");
};

/** The season a page of a title's episodes covers when the title has none. */
const NO_SEASON = 1;

/**
 * The season a show's page opens on, by the rule its clients share ({@link openingSeason}). It
 * reads the show's lowest season, and its lowest regular one only when the lowest is Specials. A
 * movie has no episodes, so any season answers its empty page.
 */
export const openingSeasonOf = async (
  db: DatabaseReader,
  userId: Id<"users">,
  title: Doc<"titles">,
): Promise<number> => {
  if (title.kind === "movie") return NO_SEASON;

  const next = await upNextEpisode(db, userId, title._id);

  if (next !== null) return next.seasonNumber;

  const lowest = await db
    .query("seasons")
    .withIndex("by_title_number", (q) => q.eq("titleId", title._id))
    .first();

  const regular =
    lowest === null || lowest.seasonNumber > 0
      ? null
      : await db
          .query("seasons")
          .withIndex("by_title_number", (q) => q.eq("titleId", title._id).gt("seasonNumber", 0))
          .first();

  const seasons = [lowest, regular].flatMap((season) =>
    season === null ? [] : [season.seasonNumber],
  );

  return openingSeason({ nextSeason: null, seasons }) ?? NO_SEASON;
};

/**
 * What one {@link scanUnwatched} reads at most: past up to `MAX_SKIPPED_EPISODES` watched episodes,
 * `SCAN_BATCH` at a time over two ranges each, with each one's progress.
 */
const SCAN_EPISODES = MAX_SKIPPED_EPISODES + 1;

const SCAN_READS: Reads = plus(
  episodesOf(SCAN_EPISODES, 2 * Math.ceil(SCAN_EPISODES / SCAN_BATCH)),
  times(queryOf(1), SCAN_EPISODES),
);

/**
 * What {@link upNextEpisode} reads at most: the latest progress and its episode, a scan past it, a
 * scan from the start, and the first episode over two ranges.
 */
export const UP_NEXT_READS: Reads = plus(
  plus(plus(queryOf(1), EPISODE_GET), times(SCAN_READS, 2)),
  episodesOf(2, 2),
);

const CONTINUE_LIMIT = 20;

const CONTINUE_SCAN = 200;

type Candidate =
  | { readonly kind: "skip" }
  | { readonly kind: "item"; readonly item: ContinueItem }
  | { readonly kind: "next"; readonly title: Doc<"titles">; readonly episode: Doc<"episodes"> };

const SKIP: Candidate = { kind: "skip" };

const candidateOf = async (
  db: DatabaseReader,
  seen: BudgetedViewer,
  budget: ReadBudget,
  row: Doc<"watchProgress">,
): Promise<Candidate> => {
  if (!budget.take(TITLE_GET)) return SKIP;

  const title = await db.get(row.titleId);

  settleRead(budget, TITLE_GET, [title]);

  if (title === null || (await seen(title)) !== "seen") return SKIP;

  const finished = isFinished(row);

  if (row.episodeId === null) {
    return finished || row.positionMs <= 0
      ? SKIP
      : {
          kind: "item",
          item: {
            reason: "resume",
            title: presentTitleCard(title),
            episode: null,
            progress: presentProgress(row),
          },
        };
  }

  if (!budget.take(EPISODE_GET)) return SKIP;

  const episode = await db.get(row.episodeId);

  settleRead(budget, EPISODE_GET, [episode]);

  if (episode === null) return SKIP;

  if (!finished && row.positionMs > 0) {
    return {
      kind: "item",
      item: {
        reason: "resume",
        title: presentTitleCard(title),
        episode: presentEpisode(episode, row),
        progress: presentProgress(row),
      },
    };
  }

  return { kind: "next", title, episode };
};

const nextItemOf = async (
  db: DatabaseReader,
  userId: Id<"users">,
  title: Doc<"titles">,
  episode: Doc<"episodes">,
  budget: ReadBudget,
): Promise<ContinueItem | null> => {
  const next = await scanUnwatched(db, userId, episode, budget.take, (reserved, read) =>
    settleRead(budget, reserved, read),
  );

  if (next === null || next.presentFileCount === 0 || !budget.take(queryOf(1))) return null;

  return {
    reason: "next",
    title: presentTitleCard(title),
    episode: await presentEpisodeFor(db, userId, next),
    progress: null,
  };
};

/**
 * Continue watching for a person, most recent first: movies and episodes in progress, and for
 * shows whose latest episode is finished, the next one. Each title appears once, and only titles
 * `seen` allows. Every read is charged to `budget`, the empty next-episode lookups included;
 * when it runs out the row holds what it found by then, most recent first.
 */
export const continueWatching = async (
  db: DatabaseReader,
  userId: Id<"users">,
  seen: BudgetedViewer,
  budget: ReadBudget,
): Promise<ReadonlyArray<ContinueItem>> => {
  if (!budget.take(queryOf(CONTINUE_SCAN))) return [];

  const rows = await db
    .query("watchProgress")
    .withIndex("by_user_played", (q) => q.eq("userId", userId))
    .order("desc")
    .take(CONTINUE_SCAN);

  const titles = new Set<Id<"titles">>();

  const latestPerTitle = rows.filter((row) => {
    if (titles.has(row.titleId)) return false;

    titles.add(row.titleId);

    return true;
  });

  const collect = async (
    candidates: ReadonlyArray<Candidate>,
    index: number,
    items: ReadonlyArray<ContinueItem>,
  ): Promise<ReadonlyArray<ContinueItem>> => {
    const candidate = candidates[index];

    if (candidate === undefined || items.length >= CONTINUE_LIMIT) return items;

    if (candidate.kind === "skip") return collect(candidates, index + 1, items);

    if (candidate.kind === "item")
      return collect(candidates, index + 1, [...items, candidate.item]);

    const next = await nextItemOf(db, userId, candidate.title, candidate.episode, budget);

    return collect(candidates, index + 1, next === null ? items : [...items, next]);
  };

  const fromBatch = async (
    start: number,
    items: ReadonlyArray<ContinueItem>,
  ): Promise<ReadonlyArray<ContinueItem>> => {
    const batch = latestPerTitle.slice(start, start + CONTINUE_LIMIT - items.length);

    if (batch.length === 0) return items;

    const candidates = await Promise.all(
      batch.map(async (row) => candidateOf(db, seen, budget, row)),
    );

    return fromBatch(start + batch.length, await collect(candidates, 0, items));
  };

  return fromBatch(0, []);
};
