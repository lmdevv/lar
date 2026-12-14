import { register } from "../../commands/movies/titles";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { paginateAtMost } from "../core/lib/paginate";
import { decidableRows, reachOf, requireItems } from "../core/permissions/grants";
import { playableBy } from "../core/permissions/items";
import { budgetedViewer, requireTitle, titleViewer, walkMovieLibraries } from "./access";
import type { BudgetedViewer } from "./access";
import { registerWithArtworkTickets } from "./artwork";
import { countGenres, rankBySimilarity, titlePage } from "./browse";
import { collectionOf } from "./membership";
import { featuredDetailOf, playStateOf } from "./playState";
import { newestAcross } from "./newest";
import {
  TITLE_GET,
  callBudget,
  libraryCheck,
  plus,
  queryOf,
  readsOf,
  settleRead,
  titlesAffordable,
  titlesOf,
} from "./reads";
import type { ReadBudget, Reads } from "./reads";
import {
  EPISODE_PAGE_MAX,
  filesOnDisk,
  presentEpisodeFacts,
  presentMediaFile,
  presentProgress,
  presentTitleCard,
  presentTitleFacts,
  presentVersion,
} from "./present";
import {
  continueWatching,
  findProgress,
  nextEpisodeAfter,
  openingSeasonOf,
  presentEpisodeFor,
  resolveEpisode,
} from "./viewing";

const ROW_SCAN = 200;

const ROW_LIMIT = 20;

const GENRE_SCAN = 1000;

const SIMILAR_SCAN = 300;

const SEARCH_SCAN = 200;

/** Titles one recommendation's TMDB id may match: one per library at most, in practice. */
const MATCHES_PER_RECOMMENDATION = 5;

/**
 * How an aggregate shares its call's reads: home rows give continue watching and the list their
 * parts first; the walk through the caller's libraries then takes most of what is left, since it
 * charges each grant key's range at its worst; the merges of each library's newest titles spend
 * the rest.
 */
const RESUME_SHARE = 0.2;

const LIST_SHARE = 0.1;

const WALK_SHARE = 0.8;

/** What one entry of a person's list reads: the entry, and its title. */
const LIST_ENTRY_READS = plus(readsOf(0, 1), TITLE_GET);

const resultLimit = (wanted: number | undefined, fallback: number, max: number): number =>
  wanted === undefined || !Number.isFinite(wanted)
    ? fallback
    : Math.min(Math.max(Math.floor(wanted), 1), max);

interface VisibleBudget {
  readonly limit: number;
  readonly scanLimit: number;
}

/**
 * The first titles of `items` that `seen` allows, read in batches with their titles found in
 * parallel. Every item read is charged to `budget` at `itemCost`, and each library `seen`
 * decides at its own cost; the read stops at `limit` titles, at `scanLimit` items, at the end of
 * `items`, or when the budget cannot pay for more, answering what it found by then.
 */
const firstSeen = async <Item>(
  items: AsyncIterable<Item>,
  titleOf: (item: Item) => Promise<Doc<"titles"> | null>,
  seen: BudgetedViewer,
  budget: ReadBudget,
  itemCost: Reads,
  { limit, scanLimit }: VisibleBudget,
): Promise<ReadonlyArray<Doc<"titles">>> => {
  if (!budget.take(queryOf(0))) return [];

  const iterator = items[Symbol.asyncIterator]();

  const fill = async (
    batch: ReadonlyArray<Item>,
    count: number,
  ): Promise<{ readonly batch: ReadonlyArray<Item>; readonly ended: boolean }> => {
    if (batch.length >= count) return { batch, ended: false };

    if (!budget.take(itemCost)) return { batch, ended: true };

    const step = await iterator.next();

    return step.done === true ? { batch, ended: true } : fill([...batch, step.value], count);
  };

  const take = async (
    found: ReadonlyArray<Doc<"titles">>,
    scan: number,
    size: number,
  ): Promise<ReadonlyArray<Doc<"titles">>> => {
    if (found.length >= limit || scan <= 0) return found;

    const { batch, ended } = await fill([], Math.min(size, scan));

    const decided = await Promise.all(
      batch.map(async (item) => {
        const title = await titleOf(item);

        settleRead(budget, TITLE_GET, [title]);

        return title === null
          ? { title, seen: "hidden" as const }
          : { title, seen: await seen(title) };
      }),
    );

    const kept = [
      ...found,
      ...decided.flatMap((one) => (one.seen === "seen" ? [one.title] : [])),
    ].slice(0, limit);

    const stop = ended || decided.some((one) => one.seen === "spent");

    return stop ? kept : take(kept, scan - batch.length, Math.max(limit * 2, 50));
  };

  try {
    return await take([], scanLimit, limit);
  } finally {
    await iterator.return?.();
  }
};

/** What one row of the title list reads besides its title: its library. */
const TITLE_ROW_READS = 2;

/** What one row reads when the list pages a genre: the genre row, its title, and its library. */
const GENRE_ROW_READS = 3;

const identityOf = (title: Doc<"titles">): ReadonlyArray<string> =>
  title.externalIds.tmdb === null ? [title._id] : [title._id, `tmdb:${title.externalIds.tmdb}`];

const namedLibrary = async (
  db: DatabaseReader,
  caller: Parameters<typeof requireItems>[1],
  libraryId: Id<"libraries">,
): Promise<void> => {
  const gate = await requireItems({ db }, caller, "view", libraryId);

  if (gate.library.kind !== "movies") fail("not_found", "No such library");
};

export const {
  home,
  list,
  genres,
  search,
  similar,
  get,
  versions,
  episodes,
  episode,
  nextEpisode,
} = registerWithArtworkTickets(register, {
  home: async (ctx, _args, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const budget = callBudget(reach);
    const viewer = (part: ReadBudget) => budgetedViewer(ctx.db, caller, reach, part);
    const resumeBudget = budget.part(RESUME_SHARE);

    const resume = await continueWatching(
      ctx.db,
      caller.userId,
      viewer(resumeBudget),
      resumeBudget,
    );

    const listBudget = budget.part(LIST_SHARE);

    const myList = await firstSeen(
      ctx.db
        .query("myList")
        .withIndex("by_user_added", (q) => q.eq("userId", caller.userId))
        .order("desc"),
      async (entry) => ctx.db.get(entry.titleId),
      viewer(listBudget),
      listBudget,
      LIST_ENTRY_READS,
      { limit: ROW_LIMIT, scanLimit: ROW_SCAN },
    );

    const { gates } = await walkMovieLibraries(ctx.db, caller, reach, budget.part(WALK_SHARE));

    const movies = (await newestAcross(ctx.db, gates, "movie", ROW_LIMIT, budget.part(0.5))).titles;

    const shows = (await newestAcross(ctx.db, gates, "show", ROW_LIMIT, budget)).titles;

    const featured = [...movies, ...shows]
      .filter((title) => title.artwork.backdrop !== null && title.presentFileCount > 0)
      .toSorted((left, right) => right.addedAt - left.addedAt)[0];

    // The billboard is the last read, so it takes what the rows left, or is left out and the
    // client asks `movies.titles.get`. `featured` passed the same gate `get` decides a title by.
    const featuredDetail =
      featured === undefined
        ? undefined
        : await featuredDetailOf(ctx.db, caller.userId, featured, budget);

    const rows = {
      featured: featured === undefined ? null : presentTitleCard(featured),
      continueWatching: [...resume],
      myList: myList.map(presentTitleCard),
      recentlyAddedMovies: movies.map(presentTitleCard),
      recentlyAddedShows: shows.map(presentTitleCard),
    };

    return featuredDetail === undefined ? rows : { ...rows, featuredDetail };
  },
  list: async (ctx, { paginationOpts, libraryId, sort, ...filter }, caller) => {
    const reach = await reachOf(ctx.db, caller);

    if (libraryId !== undefined) await namedLibrary(ctx.db, caller, libraryId);

    const page = await titlePage(
      ctx,
      { libraryId, kind: filter.kind },
      sort ?? "name",
      filter,
      titleViewer(ctx.db, caller, reach),
      paginationOpts,
      decidableRows(reach, filter.genre === undefined ? TITLE_ROW_READS : GENRE_ROW_READS),
    );

    return { ...page, page: page.page.map(presentTitleCard) };
  },
  genres: async (ctx, { kind }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const budget = callBudget(reach);
    const { gates } = await walkMovieLibraries(ctx.db, caller, reach, budget.part(WALK_SHARE));

    return [...countGenres((await newestAcross(ctx.db, gates, kind, GENRE_SCAN, budget)).titles)];
  },
  search: async (ctx, { query: typed, limit }, caller) => {
    const text = typed.trim();

    if (text.length === 0) return [];

    const reach = await reachOf(ctx.db, caller);
    const budget = callBudget(reach);
    const scan = Math.min(SEARCH_SCAN, titlesAffordable(budget));
    const reserved = titlesOf(scan);

    if (scan < 1 || !budget.take(reserved)) return [];

    const hits = await ctx.db
      .query("titles")
      .withSearchIndex("search_text", (q) => q.search("searchText", text))
      .take(scan);

    settleRead(budget, reserved, hits);

    const seen = budgetedViewer(ctx.db, caller, reach, budget);
    const decided = await Promise.all(hits.map(async (hit) => seen(hit)));
    const spentAt = decided.indexOf("spent");
    const decidable = spentAt < 0 ? hits : hits.slice(0, spentAt);

    return decidable
      .filter((_, index) => decided[index] === "seen")
      .slice(0, resultLimit(limit, 20, 50))
      .map(presentTitleCard);
  },
  similar: async (ctx, { titleId, limit }, caller) => {
    const { title, reach } = await requireTitle(ctx.db, caller, "view", titleId);
    const budget = callBudget(reach);
    const seesWithin = budgetedViewer(ctx.db, caller, reach, budget);
    const wanted = resultLimit(limit, ROW_LIMIT, 50);

    budget.take(TITLE_GET);
    budget.take(libraryCheck(reach));

    const recommended = await Promise.all(
      (title.recommendations ?? []).map(async (tmdb) => {
        const reserved = titlesOf(MATCHES_PER_RECOMMENDATION);

        if (!budget.take(reserved)) return undefined;

        const matches = await ctx.db
          .query("titles")
          .withIndex("by_kind_tmdb", (q) => q.eq("kind", title.kind).eq("externalIds.tmdb", tmdb))
          .take(MATCHES_PER_RECOMMENDATION);

        settleRead(budget, reserved, matches);

        const visible = await Promise.all(
          matches.map(
            async (match) => match._id !== title._id && (await seesWithin(match)) === "seen",
          ),
        );

        return matches.find((_, index) => visible[index] === true);
      }),
    );

    const seen = new Set<string>(identityOf(title));

    const fresh = (candidate: Doc<"titles">): boolean => {
      const keys = identityOf(candidate);

      if (keys.some((key) => seen.has(key))) return false;

      for (const key of keys) seen.add(key);

      return true;
    };

    const chosen = recommended.flatMap((match) =>
      match === undefined || !fresh(match) ? [] : [match],
    );

    const topUp =
      chosen.length >= wanted
        ? []
        : rankBySimilarity(
            title,
            (
              await newestAcross(
                ctx.db,
                (await walkMovieLibraries(ctx.db, caller, reach, budget.part(WALK_SHARE))).gates,
                title.kind,
                SIMILAR_SCAN,
                budget,
              )
            ).titles,
          ).filter(fresh);

    return [...chosen, ...topUp].slice(0, wanted).map(presentTitleCard);
  },
  get: async (ctx, { titleId }, caller) => {
    const { title } = await requireTitle(ctx.db, caller, "view", titleId);
    const { userId } = caller;

    const [facts, { files, progress, next, inMyList }, collection] = await Promise.all([
      presentTitleFacts(ctx.db, title),
      playStateOf(ctx.db, userId, title),
      collectionOf(ctx.db, titleId),
    ]);

    const upNext = next === null ? null : await presentEpisodeFor(ctx.db, userId, next);

    return {
      ...facts,
      libraryId: title.libraryId,
      sortName: title.overrides?.sortName ?? title.sortName,
      matchStatus: title.matchStatus,
      tags: title.tags ?? [],
      collection: collection === null ? null : { id: collection._id, name: collection.name },
      files: files.map(presentMediaFile),
      versions: files.map((file) => presentVersion(file, progress?.fileId ?? null)),
      progress: progress === null ? null : presentProgress(progress),
      nextEpisode: upNext,
      inMyList,
    };
  },
  versions: async (ctx, { titleId, episodeId }, caller) => {
    const { title } = await requireTitle(ctx.db, caller, "view", titleId);
    const chosen = await resolveEpisode(ctx.db, caller.userId, title, episodeId);

    // A show with no episodes has nothing to play, so it has no versions to offer.
    if (title.kind === "show" && chosen === null) return [];

    const [files, progress] = await Promise.all([
      filesOnDisk(ctx.db, title, chosen),
      findProgress(ctx.db, caller.userId, titleId, chosen?._id ?? null),
    ]);

    return files.map((file) => presentVersion(file, progress?.fileId ?? null));
  },
  episodes: async (ctx, { titleId, seasonNumber: named, paginationOpts }, caller) => {
    const { title } = await requireTitle(ctx.db, caller, "view", titleId);

    // A cursor holds within one season, and the opening season moves as the person watches.
    if (
      named === undefined &&
      (paginationOpts.cursor !== null || (paginationOpts.endCursor ?? null) !== null)
    ) {
      return fail("invalid_args", "Name the season to read past its first page");
    }

    const seasonNumber = named ?? (await openingSeasonOf(ctx.db, caller.userId, title));

    const page = await paginateAtMost(
      ctx,
      {
        table: "episodes",
        index: "by_title_order",
        where: [
          ["titleId", titleId],
          ["seasonNumber", seasonNumber],
        ],
      },
      paginationOpts,
      EPISODE_PAGE_MAX,
    );

    const [watches, facts] = await Promise.all([
      Promise.all(
        page.page.map(async (doc) => findProgress(ctx.db, caller.userId, titleId, doc._id)),
      ),
      presentEpisodeFacts(ctx.db, titleId, page.page),
    ]);

    return {
      ...page,
      page: facts.map((row, index) => {
        const watch = watches[index] ?? null;

        return Object.assign(row, { progress: watch === null ? null : presentProgress(watch) });
      }),
    };
  },
  episode: async (ctx, { episodeId }, caller) => {
    const found = await ctx.db.get(episodeId);

    if (found === null) return fail("not_found", "No such episode");

    const decide = playableBy(ctx.db, await reachOf(ctx.db, caller));
    const asEpisode = { domain: "movies", ref: { type: "episode", id: found._id } } as const;
    const asShow = { domain: "movies", ref: { type: "title", id: found.titleId } } as const;

    // It answers whoever may play the episode, as `movies.play.start` decides it, and no one
    // else: a guest reads only an episode their share link or session covers.
    if (!(await decide(asEpisode)) && !(await decide(asShow))) {
      return fail("not_found", "No such episode");
    }

    return presentEpisodeFor(ctx.db, caller.userId, found);
  },
  nextEpisode: async (ctx, { episodeId }, caller) => {
    const current = await ctx.db.get(episodeId);

    if (current === null) return fail("not_found", "No such episode");

    await requireTitle(ctx.db, caller, "view", current.titleId);

    const next = await nextEpisodeAfter(ctx.db, current);

    return next === null ? null : presentEpisodeFor(ctx.db, caller.userId, next);
  },
});
