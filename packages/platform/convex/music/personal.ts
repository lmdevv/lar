import type { Handlers } from "../../commands/music/library";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { reachOf } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { callBudget, settleRead, times } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import { ALBUM_FACTS, budgetedGates, walkMusicLibraries } from "./access";
import type { Gates, Walked } from "./access";
import { addRanks, rankAtHeat } from "./heat";
import { trackFacts } from "./items";
import { decadeOf, decadeTarget, genreTarget, mixFills, mixKey, mixTitle } from "./mixes";
import type { MixCall, MixTarget } from "./mixes";
import { ARTIST_ART_READS, artistArt, likedAmong, musicPresenter } from "./present";
import type { AlbumCard, ArtistCard, MusicPresenter, Track } from "./present";
import { LIKED_READS, getsOf, paid, rowsOf } from "./reads";

/**
 * `music.library.personal`: Home's shelves built from what the caller plays, read from their
 * listening stats (`listening.ts`) by counts and ranks alone. Every row is decided again as it is
 * read, as Recently played is: its library still visible to the caller, a song past a kid's
 * filter and on disk, an album with a song on disk. Each shelf reads a few more rows than it
 * shows, so rows decided away leave it full, all within one call's read budget.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Albums Quick picks shows, the person's hottest now, and the album rows it reads for them. */
const QUICK_PICKS = 8;

const QUICK_PICKS_READ = 24;

/** Songs On repeat shows, and the song rows it reads for them, hottest first. */
const ON_REPEAT = 20;

const ON_REPEAT_READ = 60;

/**
 * How hot a song played often (`OFTEN_PLAYS` in `listening.ts`) must be now for On repeat: about
 * one play this month.
 */
const ON_REPEAT_HEAT = 1;

/** Artists Top artists shows, and the artist rows it reads for them. */
const TOP_ARTISTS = 12;

const TOP_ARTISTS_READ = 36;

/** Songs Forgotten favorites shows, from the person's most played songs it looks through. */
const FORGOTTEN = 20;

const FORGOTTEN_FROM = 200;

/** The plays a forgotten favorite needs, and how long since its last play. */
const FORGOTTEN_PLAYS = 5;

const FORGOTTEN_AFTER_MS = 60 * DAY_MS;

/** Forgotten favorites whose songs it reads to fill its shelf. */
const FORGOTTEN_READ = 2 * FORGOTTEN;

/** Albums Never played shows, how long ago they were added at least, and the albums it reads. */
const NEVER_PLAYED = 12;

const NEVER_PLAYED_AFTER_MS = 14 * DAY_MS;

const NEVER_PLAYED_PER_LIBRARY = 16;

/** Albums whose plays Never played looks up at once. */
const NEVER_PLAYED_AT_ONCE = 12;

/** Mixes offered, at most of each kind, and the candidates of each kind checked. */
const MIXES_PER_KIND = 2;

const MIX_CANDIDATES = 4;

type AlbumRow = Doc<"albumPlays">;

type ArtistRow = Doc<"artistPlays">;

type TrackRow = Doc<"trackPlays">;

/** A row's subject as read, kept with the row's rank. */
interface Ranked<Subject> {
  readonly rank: number;
  readonly doc: Subject;
}

/** Gets `ids` of `table` when `budget` pays for them; nulls for those gone, none once it cannot. */
const getAll = async <T extends "tracks" | "albums" | "artists">(
  db: DatabaseReader,
  budget: ReadBudget,
  table: T,
  ids: ReadonlyArray<Id<T>>,
): Promise<ReadonlyArray<Doc<T> | null>> =>
  (await paid(budget, getsOf(table, ids.length), async () =>
    Promise.all(ids.map(async (id) => db.get(table, id))),
  )) ?? [];

/**
 * The caller's view of each library: from the libraries the walk found, and decided through
 * `fallback` only when the walk stopped short of the last.
 */
const viewGates = (walked: Walked, fallback: Gates): Gates => {
  const known = new Map(walked.gates.map((gate) => [gate.library._id, gate]));

  return async (libraryId) =>
    known.get(libraryId) ?? (walked.complete ? null : fallback(libraryId));
};

const seesAlbum = async (sees: Gates, album: Doc<"albums"> | null): Promise<boolean> =>
  album !== null &&
  album.trackCount > 0 &&
  (await sees(album.libraryId))?.admits(ALBUM_FACTS) === true;

const seesTrack = async (sees: Gates, track: Doc<"tracks"> | null): Promise<boolean> =>
  track !== null &&
  !track.missing &&
  (await sees(track.libraryId))?.admits(trackFacts(track)) === true;

const seesArtist = async (sees: Gates, artist: Doc<"artists"> | null): Promise<boolean> =>
  artist !== null &&
  (artist.albumCount > 0 || (artist.trackCount ?? 0) > 0) &&
  (await sees(artist.libraryId))?.admits(ALBUM_FACTS) === true;

/** The subjects of `rows` the caller still sees, in the rows' order, with their ranks. */
const visible = async <Subject>(
  rows: ReadonlyArray<{ readonly rank: number }>,
  subjects: ReadonlyArray<Subject | null>,
  sees: (subject: Subject | null) => Promise<boolean>,
): Promise<ReadonlyArray<Ranked<Subject>>> => {
  const seen = await Promise.all(subjects.map(async (subject) => sees(subject)));

  return rows.flatMap((row, index) => {
    const doc = subjects[index] ?? null;

    return seen[index] === true && doc !== null ? [{ rank: row.rank, doc }] : [];
  });
};

/** Songs as the music commands answer them, with whether the caller likes each. */
const presentTracks = async (
  db: DatabaseReader,
  budget: ReadBudget,
  userId: Id<"users">,
  present: MusicPresenter,
  tracks: ReadonlyArray<Doc<"tracks">>,
): Promise<ReadonlyArray<Track>> => {
  const liked = budget.take(times(LIKED_READS, tracks.length))
    ? await likedAmong(
        db,
        userId,
        tracks.map((track) => track._id),
      )
    : new Set<Id<"tracks">>();

  return Promise.all(tracks.map(async (track) => present.track(track, liked.has(track._id))));
};

/** The person's hottest albums now that they still see, hottest first. */
const hottestAlbums = async (
  db: DatabaseReader,
  budget: ReadBudget,
  userId: Id<"users">,
  sees: Gates,
): Promise<ReadonlyArray<Ranked<Doc<"albums">>>> => {
  const rows: ReadonlyArray<AlbumRow> =
    (await paid(budget, rowsOf("albumPlays", QUICK_PICKS_READ), async () =>
      db
        .query("albumPlays")
        .withIndex("by_user_rank", (q) => q.eq("userId", userId))
        .order("desc")
        .take(QUICK_PICKS_READ),
    )) ?? [];

  const albums = await getAll(
    db,
    budget,
    "albums",
    rows.map((row) => row.albumId),
  );

  return visible(rows, albums, async (album) => seesAlbum(sees, album));
};

/**
 * Songs played `OFTEN_PLAYS` times or more and at least `ON_REPEAT_HEAT` hot now, hottest
 * first.
 */
const onRepeat = async (
  db: DatabaseReader,
  budget: ReadBudget,
  userId: Id<"users">,
  sees: Gates,
  now: number,
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const rows: ReadonlyArray<TrackRow> =
    (await paid(budget, rowsOf("trackPlays", ON_REPEAT_READ), async () =>
      db
        .query("trackPlays")
        .withIndex("by_user_often_rank", (q) =>
          q.eq("userId", userId).eq("often", true).gte("rank", rankAtHeat(ON_REPEAT_HEAT, now)),
        )
        .order("desc")
        .take(ON_REPEAT_READ),
    )) ?? [];

  const tracks = await getAll(
    db,
    budget,
    "tracks",
    rows.map((row) => row.trackId),
  );

  const kept = await visible(rows, tracks, async (track) => seesTrack(sees, track));

  return kept.slice(0, ON_REPEAT).map(({ doc }) => doc);
};

/**
 * The person's hottest artists now, one per name across libraries: each name's entries summed by
 * rank and shown by its hottest entry the caller sees.
 */
const topArtists = async (
  db: DatabaseReader,
  budget: ReadBudget,
  userId: Id<"users">,
  sees: Gates,
): Promise<ReadonlyArray<Doc<"artists">>> => {
  const rows: ReadonlyArray<ArtistRow> =
    (await paid(budget, rowsOf("artistPlays", TOP_ARTISTS_READ), async () =>
      db
        .query("artistPlays")
        .withIndex("by_user_rank", (q) => q.eq("userId", userId))
        .order("desc")
        .take(TOP_ARTISTS_READ),
    )) ?? [];

  const artists = await getAll(
    db,
    budget,
    "artists",
    rows.map((row) => row.artistId),
  );

  const seen = await visible(rows, artists, async (artist) => seesArtist(sees, artist));
  const byName = new Map<string, Ranked<Doc<"artists">>>();

  for (const entry of seen) {
    const known = byName.get(entry.doc.key);

    byName.set(
      entry.doc.key,
      known === undefined ? entry : { rank: addRanks(known.rank, entry.rank), doc: known.doc },
    );
  }

  return [...byName.values()]
    .toSorted((left, right) => right.rank - left.rank)
    .slice(0, TOP_ARTISTS)
    .map(({ doc }) => doc);
};

/**
 * Of the person's `FORGOTTEN_FROM` most played songs, those played `FORGOTTEN_PLAYS` times or more
 * and not in the last `FORGOTTEN_AFTER_MS`, most played first.
 */
const forgotten = async (
  db: DatabaseReader,
  budget: ReadBudget,
  userId: Id<"users">,
  sees: Gates,
  now: number,
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const most: ReadonlyArray<TrackRow> =
    (await paid(budget, rowsOf("trackPlays", FORGOTTEN_FROM), async () =>
      db
        .query("trackPlays")
        .withIndex("by_user_count", (q) => q.eq("userId", userId).gte("count", FORGOTTEN_PLAYS))
        .order("desc")
        .take(FORGOTTEN_FROM),
    )) ?? [];

  const rows = most
    .filter((row) => row.lastPlayedAt <= now - FORGOTTEN_AFTER_MS)
    .slice(0, FORGOTTEN_READ);

  const tracks = await getAll(
    db,
    budget,
    "tracks",
    rows.map((row) => row.trackId),
  );

  const kept = await visible(rows, tracks, async (track) => seesTrack(sees, track));

  return kept.slice(0, FORGOTTEN).map(({ doc }) => doc);
};

const byNewest = (left: Doc<"albums">, right: Doc<"albums">): number =>
  right.addedAt - left.addedAt || (right.tie < left.tie ? -1 : 1);

/** Of `albums` in order, the first `NEVER_PLAYED` the person has no plays of. */
const unplayed = async (
  db: DatabaseReader,
  budget: ReadBudget,
  userId: Id<"users">,
  albums: ReadonlyArray<Doc<"albums">>,
  found: ReadonlyArray<Doc<"albums">> = [],
): Promise<ReadonlyArray<Doc<"albums">>> => {
  if (albums.length === 0 || found.length >= NEVER_PLAYED) return found;

  const chunk = albums.slice(0, NEVER_PLAYED_AT_ONCE);
  const cost = rowsOf("albumPlays", chunk.length, chunk.length);

  if (!budget.take(cost)) return found;

  const plays = await Promise.all(
    chunk.map(async (album) =>
      db
        .query("albumPlays")
        .withIndex("by_user_album", (q) => q.eq("userId", userId).eq("albumId", album._id))
        .first(),
    ),
  );

  settleRead(budget, cost, plays);

  const fresh = chunk.filter((_, index) => plays[index] === null);

  return unplayed(db, budget, userId, albums.slice(chunk.length), [...found, ...fresh]);
};

/** Albums added over `NEVER_PLAYED_AFTER_MS` ago that the person never played, newest first. */
const neverPlayed = async (
  db: DatabaseReader,
  budget: ReadBudget,
  userId: Id<"users">,
  walked: Walked,
  now: number,
): Promise<ReadonlyArray<Doc<"albums">>> => {
  const before = now - NEVER_PLAYED_AFTER_MS;

  const newest = await Promise.all(
    walked.gates.map(async (gate) => {
      const albums =
        (await paid(budget, rowsOf("albums", NEVER_PLAYED_PER_LIBRARY), async () =>
          db
            .query("albums")
            .withIndex("by_library_added", (q) =>
              q.eq("libraryId", gate.library._id).lte("addedAt", before),
            )
            .order("desc")
            .take(NEVER_PLAYED_PER_LIBRARY),
        )) ?? [];

      return albums.filter((album) => album.trackCount > 0 && gate.admits(ALBUM_FACTS));
    }),
  );

  const found = await unplayed(db, budget, userId, newest.flat().toSorted(byNewest));

  return found.slice(0, NEVER_PLAYED);
};

/** A mix Home offers, as `music.library.personal` answers it. */
type Mix = Awaited<ReturnType<Handlers["personal"]>>["mixes"][number];

/**
 * Of `candidates` in order, the first `MIXES_PER_KIND` whose day-free read finds `MIX_MIN_SONGS`
 * songs the caller may play (`mixFills`), each with its artwork. Each candidate's read runs under
 * the same fixed allowance as when the mix opens, never more; a candidate the call's budget cannot
 * set that allowance aside for is not offered, so a crowded Home offers fewer mixes, never one
 * that opens short.
 */
const fillingMixes = async (
  call: MixCall,
  userId: Id<"users">,
  candidates: ReadonlyArray<{ readonly target: MixTarget; readonly artUrl: string | null }>,
  found: ReadonlyArray<Mix> = [],
): Promise<ReadonlyArray<Mix>> => {
  const [next, ...rest] = candidates;

  if (next === undefined || found.length >= MIXES_PER_KIND) return found;

  const { target, artUrl } = next;
  const key = mixKey(target);

  const fills = await mixFills(call, userId, target);

  const mix: ReadonlyArray<Mix> = fills
    ? [{ kind: target.kind, key, title: mixTitle(target), artUrl }]
    : [];

  return fillingMixes(call, userId, rest, [...found, ...mix]);
};

/**
 * The genre or decade mixes of the person's hottest albums, each weighed by its albums' heat
 * relative to the hottest, heaviest first, with the artwork of its hottest album that has some.
 * An album `targetOf` finds no mix for counts toward none.
 */
const weighed = (
  albums: ReadonlyArray<Ranked<Doc<"albums">>>,
  targetOf: (album: Doc<"albums">) => MixTarget | null,
): ReadonlyArray<{ readonly target: MixTarget; readonly art: string | null }> => {
  const top = albums[0]?.rank ?? 0;
  const groups = new Map<string, { target: MixTarget; weight: number; art: string | null }>();

  for (const { rank, doc } of albums) {
    const target = targetOf(doc);

    if (target === null) continue;

    const key = mixKey(target);
    const known = groups.get(key);
    const weight = 2 ** (rank - top);

    groups.set(key, {
      target,
      weight: (known?.weight ?? 0) + weight,
      art: known?.art ?? doc.artHash,
    });
  }

  return [...groups.values()]
    .toSorted((left, right) => right.weight - left.weight)
    .slice(0, MIX_CANDIDATES)
    .map(({ target, art }) => ({ target, art }));
};

/**
 * Up to two artist mixes of the person's top artists, then two genre and two decade mixes of
 * their hottest albums, each able to fill `MIX_MIN_SONGS` songs, shown one of each kind in turn.
 */
const mixesFor = async (
  call: MixCall,
  userId: Id<"users">,
  present: MusicPresenter,
  artists: ReadonlyArray<{ readonly doc: Doc<"artists">; readonly card: ArtistCard }>,
  albums: ReadonlyArray<Ranked<Doc<"albums">>>,
): Promise<ReadonlyArray<Mix>> => {
  const artistMixes = await fillingMixes(
    call,
    userId,
    artists.slice(0, MIX_CANDIDATES).map(({ doc, card }) => ({
      target: { kind: "artist", artist: doc },
      artUrl: card.artUrl,
    })),
  );

  const candidates = async (targetOf: (album: Doc<"albums">) => MixTarget | null) =>
    Promise.all(
      weighed(albums, targetOf).map(async ({ target, art }) => ({
        target,
        artUrl: await present.art(art),
      })),
    );

  const genres = await candidates((album) =>
    album.genre === null ? null : genreTarget(album.genre),
  );

  const decades = await candidates((album) =>
    album.year === null ? null : decadeTarget(decadeOf(album.year)),
  );

  const genreMixes = await fillingMixes(call, userId, genres);
  const decadeMixes = await fillingMixes(call, userId, decades);

  return Array.from({ length: MIXES_PER_KIND }, (_, index) =>
    [artistMixes[index], genreMixes[index], decadeMixes[index]].filter((mix) => mix !== undefined),
  ).flat();
};

/** Artist cards for `artists`, each with its artwork while the budget pays for its fallback. */
const presentArtists = async (
  db: DatabaseReader,
  budget: ReadBudget,
  present: MusicPresenter,
  artists: ReadonlyArray<Doc<"artists">>,
): Promise<ReadonlyArray<{ readonly doc: Doc<"artists">; readonly card: ArtistCard }>> =>
  Promise.all(
    artists.map(async (doc) => ({
      doc,
      card: budget.take(ARTIST_ART_READS)
        ? await present.artist(doc, await artistArt(db, doc))
        : await present.artist(doc, doc.artHash),
    })),
  );

const presentAlbums = async (
  present: MusicPresenter,
  albums: ReadonlyArray<Doc<"albums">>,
): Promise<Array<AlbumCard>> => Promise.all(albums.map(async (album) => present.album(album)));

/** `music.library.personal`: the caller's shelves from what they play. */
export const personalShelves: Handlers["personal"] = async (ctx, _args, caller) => {
  const now = Date.now();
  const { userId } = caller;
  const reach: Reach = await reachOf(ctx.db, caller);
  const budget = callBudget(reach);
  const walked = await walkMusicLibraries(ctx.db, reach, budget.part(0.25));
  const sees = viewGates(walked, budgetedGates(ctx.db, reach, "view", budget));
  const present = musicPresenter();

  const hottest = await hottestAlbums(ctx.db, budget, userId, sees);
  const repeat = await onRepeat(ctx.db, budget, userId, sees, now);

  const artists = await presentArtists(
    ctx.db,
    budget,
    present,
    await topArtists(ctx.db, budget, userId, sees),
  );

  const favorites = await forgotten(ctx.db, budget, userId, sees, now);
  const unheard = await neverPlayed(ctx.db, budget, userId, walked, now);

  // The shelves' songs take their likes before the mixes are looked for, so a search for mixes
  // that uses up the read budget never shows a liked song as not liked.
  const onRepeatSongs = await presentTracks(ctx.db, budget, userId, present, repeat);
  const forgottenSongs = await presentTracks(ctx.db, budget, userId, present, favorites);

  const mixes = await mixesFor(
    { db: ctx.db, reach, walked, budget },
    userId,
    present,
    artists,
    hottest,
  );

  return {
    quickPicks: await presentAlbums(
      present,
      hottest.slice(0, QUICK_PICKS).map(({ doc }) => doc),
    ),
    onRepeat: [...onRepeatSongs],
    topArtists: artists.map(({ card }) => card),
    forgotten: [...forgottenSongs],
    neverPlayed: await presentAlbums(present, unheard),
    mixes: [...mixes],
  };
};
