import { describe, expect, it } from "vitest";

import type { Restrictions } from "../../commands/access";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { patchByHand } from "../admin";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { guestOf } from "../guests";
import { seedLibraries, share, unshare } from "../probe";
import type { Song } from "../probe";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { claimScan, finishScan, musicLibrary, trackIdsAt, upsertAll } from "./catalog";
import { musicTrack } from "./scanned";
import { albumsByTitle, allPages, at, musicShelf, onAlbum, trackAt } from "./shelf";
import type { Shelf } from "./shelf";
import { addedAgo, catalogOf, dayOf, days, playedAgo, playsOf } from "./stats";

const stack = coreStackFromEnvFile();

const EXPLICIT_FILTER: Restrictions = {
  maxMovieAge: null,
  hideUnrated: false,
  hideExplicitMusic: true,
  libraries: null,
};

const shelvesOf = (who: Member) => who.signedIn.client.query(api.music.library.personal, {});

const mixOf = (who: Member, kind: "artist" | "genre" | "decade", key: string, day = dayOf()) =>
  who.signedIn.client.query(api.music.library.mix, { kind, key, day });

const idsOf = (rows: ReadonlyArray<{ readonly id: string }>): ReadonlyArray<string> =>
  rows.map((row) => row.id);

/** `value`, or a test failure naming `what` when it is absent. */
const must = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`no ${what}`);

  return value;
};

/** The song of a shelf named `name`, by its place among the songs seeded. */
const named = (shelf: Shelf, songs: ReadonlyArray<Song>, name: string): Id<"tracks"> =>
  trackAt(
    shelf,
    songs.findIndex((song) => song.name === name),
  );

/** Turns the explicit filter on for `who`, as the shared admin. */
const filterExplicit = async (core: CoreStack, who: Member): Promise<void> => {
  const admin = await sharedAdmin(core);

  await admin.signedIn.client.mutation(api.core.restrictions.set, {
    userId: who.userId,
    restrictions: EXPLICIT_FILTER,
  });
};

/** `count` songs by `artist` of `genre` and `year`, five to an album. */
const songsBy = (artist: string, genre: string, year: number, count: number): ReadonlyArray<Song> =>
  Array.from({ length: count }, (_, n) => ({
    name: `${artist} ${n}`,
    explicit: false,
    album: `${artist} album ${Math.floor(n / 5)}`,
    artist,
    genre,
    year,
  }));

/** 10 artists of 2 albums of 8 songs, a year apart from 2001; every fourth song explicit. */
const popSongs: ReadonlyArray<Song> = Array.from({ length: 160 }, (_, n) => {
  const album = Math.floor(n / 8);

  return {
    name: `Pop song ${n}`,
    explicit: n % 4 === 0,
    album: `Pop album ${album}`,
    artist: `Pop ${Math.floor(album / 2)}`,
    genre: "Pop",
    year: 2001 + (album % 10),
  };
});

/** The id of the artist named `name` among those `who` sees. */
const artistNamed = async (who: Member, name: string): Promise<string> => {
  const { rows } = await allPages((cursor) =>
    who.signedIn.client.query(api.music.artists.list, {
      paginationOpts: { numItems: 50, cursor },
    }),
  );

  return must(
    rows.find((one) => one.name === name),
    `artist ${name}`,
  ).id;
};

/** How many of `ids` each key of `keyOf` holds. */
const countsBy = (
  ids: ReadonlyArray<string>,
  keyOf: (id: string) => string,
): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();

  for (const id of ids) counts.set(keyOf(id), (counts.get(keyOf(id)) ?? 0) + 1);

  return counts;
};

/** How many of `ids` each key of `keyOf` holds, the most of any key. */
const most = (ids: ReadonlyArray<string>, keyOf: (id: string) => string): number =>
  Math.max(0, ...countsBy(ids, keyOf).values());

/** Whether `ids` are the songs of `songs`, each once. */
const isSetOf = (ids: ReadonlyArray<string>, songs: ReadonlySet<string>): boolean =>
  ids.length === songs.size && new Set(ids).size === songs.size && ids.every((id) => songs.has(id));

/** `count` days as `music.library.mix` takes them, from 2027-01-01 on. */
const daysFrom2027 = (count: number): ReadonlyArray<string> =>
  Array.from({ length: count }, (_, n) =>
    new Date(Date.UTC(2027, 0, 1 + n)).toISOString().slice(0, 10),
  );

/** Openings run at once: the stack answers 16 queries at a time and refuses those that wait too long. */
const OPENED_AT_ONCE = 15;

/** Runs `open` on each item, {@link OPENED_AT_ONCE} at a time, and answers the results in order. */
const openEach = async <Item, Opened>(
  items: ReadonlyArray<Item>,
  open: (item: Item) => Promise<Opened>,
): Promise<ReadonlyArray<Opened>> => {
  const opened = await inOrder(
    Array.from({ length: Math.ceil(items.length / OPENED_AT_ONCE) }, (_, n) =>
      items.slice(n * OPENED_AT_ONCE, (n + 1) * OPENED_AT_ONCE),
    ),
    async (chunk) => Promise.all(chunk.map(open)),
  );

  return opened.flat();
};

/**
 * Of 120 days from 2027-01-01, those whose mix of `genre` or of the decade from `decade` is not
 * `songs`, each with the songs both held.
 */
const shortDays = async (
  who: Member,
  genre: string,
  decade: string,
  songs: ReadonlySet<string>,
): Promise<ReadonlyArray<readonly [string, number, number]>> => {
  const opened = await openEach(daysFrom2027(120), async (day) => ({
    day,
    genre: (await mixOf(who, "genre", genre, day)).trackIds,
    decade: (await mixOf(who, "decade", decade, day)).trackIds,
  }));

  return opened.flatMap((day) =>
    isSetOf(day.genre, songs) && isSetOf(day.decade, songs)
      ? []
      : [[day.day, day.genre.length, day.decade.length] as const],
  );
};

/** `count` songs of one album each, by `artist`, all explicit or all clean. */
const singles = (
  artist: string,
  genre: string,
  years: (n: number) => number,
  count: number,
  explicit: boolean,
): ReadonlyArray<Song> =>
  Array.from({ length: count }, (_, n) => ({
    name: `${artist} ${n}`,
    explicit,
    album: `${artist} single ${n}`,
    artist,
    genre,
    year: years(n),
  }));

/** `count` clean songs by `artist`, ten to an album. */
const tens = (artist: string, genre: string, year: number, count: number): ReadonlyArray<Song> =>
  Array.from({ length: count }, (_, n) => ({
    name: `${artist} ${n}`,
    explicit: false,
    album: `${artist} album ${Math.floor(n / 10)}`,
    artist,
    genre,
    year,
  }));

/** `albums` albums of ten explicit songs by `artist` of `genre`, album n from the year `years(n)`. */
const explicitTens = (
  artist: string,
  genre: string,
  years: (n: number) => number,
  albums: number,
): ReadonlyArray<Song> =>
  Array.from({ length: 10 * albums }, (_, n) => ({
    name: `${artist} ${n}`,
    explicit: true,
    album: `${artist} album ${Math.floor(n / 10)}`,
    artist,
    genre,
    year: years(Math.floor(n / 10)),
  }));

/**
 * What a widened song's own field holds: with the rest of the song, a little under the 28 KiB the
 * catalog writer keeps a song within, as long tags, paths, and fingerprints can make it.
 */
const WIDE_BYTES = 26_000;

/** Songs widened by one write, so each write stays a small part of a call's limits. */
const WIDEN_AT_ONCE = 100;

/** Makes each of `trackIds` nearly as wide as the catalog writer lets a song be. */
const widen = async (core: CoreStack, trackIds: ReadonlyArray<Id<"tracks">>): Promise<void> => {
  const wide = "w".repeat(WIDE_BYTES);

  await inOrder(
    Array.from({ length: Math.ceil(trackIds.length / WIDEN_AT_ONCE) }, (_, n) =>
      trackIds.slice(n * WIDEN_AT_ONCE, (n + 1) * WIDEN_AT_ONCE),
    ),
    async (ids) => patchByHand(core, "tracks", ids, { lyricsFiles: wide }),
  );
};

/** A mix Home offered that opened with fewer than 15 songs on a day. */
interface ShortOpening {
  readonly title: string;
  readonly day: string;
  readonly songs: number;
}

/** The titles of the mixes Home offers `who`, and those that open with fewer than 15 songs on any of `on`. */
const openedOffers = async (
  who: Member,
  on: ReadonlyArray<string>,
): Promise<{
  readonly offered: ReadonlyArray<string>;
  readonly short: ReadonlyArray<ShortOpening>;
}> => {
  const { mixes } = await shelvesOf(who);

  const openings = mixes.flatMap((mix) => on.map((day) => ({ mix, day })));

  const opened = await openEach(openings, async ({ mix, day }) => ({
    title: mix.title,
    day,
    songs: (await mixOf(who, mix.kind, mix.key, day)).trackIds.length,
  }));

  return {
    offered: mixes.map((mix) => mix.title),
    short: opened.filter((opening) => opening.songs < 15),
  };
};

/**
 * A catalog a listener with the explicit filter sees: its libraries in the order a walk finds
 * them, the songs made nearly as wide as the writer allows, and the songs played five times each.
 */
interface Catalog {
  readonly name: string;
  readonly libraries: ReadonlyArray<ReadonlyArray<Song>>;
  readonly wide: (song: Song) => boolean;
  readonly played: ReadonlyArray<string>;
}

/** Seeds `catalog` for a new listener with the explicit filter on, and opens what Home offers them. */
const openedOffersOf = async (core: CoreStack, catalog: Catalog, on: ReadonlyArray<string>) => {
  const [manager, kid] = await Promise.all([member(core, "catalog-manager"), member(core, "kid")]);

  const libraries = await seedLibraries(
    core,
    manager,
    catalog.libraries.map((songs) => ({
      name: `catalog-${unique()}`,
      kind: "music" as const,
      items: [...songs],
    })),
  );

  await inOrder(libraries, async (library) =>
    share(manager, library.libraryId, { kind: "user", userId: kid.userId }, "view"),
  );

  const seeded = libraries.flatMap((library, n) =>
    library.itemIds.map((id, k) => ({ id, song: at(at(catalog.libraries, n), k) })),
  );

  await widen(
    core,
    seeded.filter(({ song }) => catalog.wide(song)).map(({ id }) => id),
  );

  await playedAgo(
    kid,
    catalog.played.flatMap((name) =>
      playsOf(
        must(
          seeded.find(({ song }) => song.name === name),
          `song ${name}`,
        ).id,
        5,
      ),
    ),
  );
  await filterExplicit(core, kid);

  return { name: catalog.name, ...(await openedOffers(kid, on)) };
};

/** Whether a song is explicit. */
const isExplicit = (song: Song): boolean => song.explicit;

/** `count` clean songs by `artist` on one album of `genre` and `year`. */
const cleanAlbum = (
  artist: string,
  album: string,
  genre: string,
  year: number,
  count: number,
): ReadonlyArray<Song> =>
  Array.from({ length: count }, (_, n) => ({
    name: `${album} ${n}`,
    explicit: false,
    album,
    artist,
    genre,
    year,
  }));

/**
 * Opens the genre's and decade's mixes Home offers a listener with the explicit filter on 120
 * days: 20 songs they may play on two albums of 1990, then `blocked` albums of ten explicit songs
 * over 1991 to 1999, each nearly as wide as the writer allows, so a day's reads of them cost
 * most of a call's budget.
 */
const wideOpenings = async (core: CoreStack, blocked: number) => {
  const kid = await member(core, "kid");
  const genre = `Wide ${unique()}`;

  const songs: ReadonlyArray<Song> = [
    ...tens(`Clean ${genre}`, genre, 1990, 20),
    ...explicitTens(`Rude ${genre}`, genre, (n) => 1991 + (n % 9), blocked),
  ];

  const shelf = await musicShelf(core, [kid], songs);

  await widen(core, shelf.library.itemIds.slice(20));
  await playedAgo(kid, playsOf(trackAt(shelf, 0), 5));
  await filterExplicit(core, kid);

  return { genre, ...(await openedOffers(kid, daysFrom2027(120))) };
};

describe.skipIf(stack === undefined)("music home shelves", { timeout: 300_000 }, () => {
  it("answers only albums never played to someone with no plays, newest first, added over two weeks ago", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const titles = Array.from({ length: 15 }, (_, n) => `Unheard ${n}`);

    const shelf = await musicShelf(
      stack,
      [aiko],
      titles.map((title) => onAlbum(title, `${title} song`)),
    );

    const albums = await albumsByTitle(aiko);

    // Album n was added 20 + n days ago; the last one 5 days ago, too new.
    await inOrder([...titles.entries()], async ([n, title]) =>
      addedAgo(stack, must(albums.get(title), title), days(n === 14 ? 5 : 20 + n)),
    );

    const empty = await shelvesOf(aiko);

    expect(empty).toEqual({
      quickPicks: [],
      onRepeat: [],
      topArtists: [],
      forgotten: [],
      neverPlayed: empty.neverPlayed,
      mixes: [],
    });
    expect(empty.neverPlayed.map((album) => album.title)).toEqual(titles.slice(0, 12));

    await playedAgo(aiko, playsOf(trackAt(shelf, 0), 1));

    const played = await shelvesOf(aiko);

    expect(played.neverPlayed.map((album) => album.title)).toEqual(titles.slice(1, 13));
    expect(played.quickPicks.map((album) => album.title)).toEqual(["Unheard 0"]);
  });

  it("picks the albums played most now for Quick picks, hottest first, at most 8", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const songs = [
      ...Array.from({ length: 10 }, (_, n) => onAlbum(`Pick ${n}`, `Pick song ${n}`)),
      onAlbum("Pick old", "Pick old song"),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);

    // Album n played n + 1 times today; the old album 30 times, ten months ago.
    await playedAgo(aiko, [
      ...Array.from({ length: 10 }, (_, n) => playsOf(trackAt(shelf, n), n + 1)).flat(),
      ...playsOf(named(shelf, songs, "Pick old song"), 30, days(300)),
    ]);

    const { quickPicks } = await shelvesOf(aiko);

    expect(quickPicks.map((album) => album.title)).toEqual(
      [9, 8, 7, 6, 5, 4, 3, 2].map((n) => `Pick ${n}`),
    );
  });

  it("puts songs played 3 times and about once this month On repeat, hottest first, at most 20", async () => {
    if (stack === undefined) return;
    const [aiko, ben] = await Promise.all([member(stack, "aiko"), member(stack, "ben")]);
    const loops = Array.from({ length: 22 }, (_, n) => onAlbum("Loops", `Loop ${n}`));

    const songs = [
      onAlbum("Repeat", "Fresh three"),
      onAlbum("Repeat", "Fresh two"),
      onAlbum("Repeat", "Steady"),
      onAlbum("Repeat", "Just warm"),
      onAlbum("Repeat", "Just cool"),
      onAlbum("Repeat", "Long ago"),
      ...loops,
    ];

    const shelf = await musicShelf(stack, [aiko, ben], songs);
    const song = (name: string) => named(shelf, songs, name);

    await playedAgo(aiko, [
      ...playsOf(song("Fresh three"), 3),
      ...playsOf(song("Fresh two"), 2),
      // Heat 10 · 2^(−45/30) ≈ 3.5, 4 · 2^(−59/30) ≈ 1.02, 4 · 2^(−61/30) ≈ 0.98, 3 · 2^(−3).
      ...playsOf(song("Steady"), 10, days(45)),
      ...playsOf(song("Just warm"), 4, days(59)),
      ...playsOf(song("Just cool"), 4, days(61)),
      ...playsOf(song("Long ago"), 3, days(90)),
    ]);

    await playedAgo(
      ben,
      loops.flatMap((loop) => playsOf(song(loop.name), 3)),
    );

    expect(idsOf((await shelvesOf(aiko)).onRepeat)).toEqual([
      song("Steady"),
      song("Fresh three"),
      song("Just warm"),
    ]);
    expect((await shelvesOf(ben)).onRepeat).toHaveLength(20);

    // A song no longer on disk leaves the shelf.
    await patchByHand(stack, "tracks", [song("Fresh three")], { missing: true });

    expect(idsOf((await shelvesOf(aiko)).onRepeat)).toEqual([song("Steady"), song("Just warm")]);
  });

  it("finds On repeat's songs behind any number of hotter songs played twice", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const songs = [
      onAlbum("Repeat", "Three times"),
      ...Array.from({ length: 100 }, (_, n) => onAlbum(`Twice ${n % 10}`, `Twice ${n}`)),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);
    const song = (name: string) => named(shelf, songs, name);

    await playedAgo(aiko, [
      // Heat 3 · 2^(−20/30) ≈ 1.9, below each song played twice today, about 2.
      ...playsOf(song("Three times"), 3, days(20)),
      ...songs.slice(1).flatMap((twice) => playsOf(song(twice.name), 2)),
    ]);

    expect(idsOf((await shelvesOf(aiko)).onRepeat)).toEqual([song("Three times")]);
  });

  it("brings back songs played 5 times and not in 60 days as Forgotten favorites, most played first, at most 20", async () => {
    if (stack === undefined) return;
    const [aiko, ben] = await Promise.all([member(stack, "aiko"), member(stack, "ben")]);
    const old = Array.from({ length: 22 }, (_, n) => onAlbum("Old loves", `Old love ${n}`));

    const songs = [
      onAlbum("Faded", "Faded eight"),
      onAlbum("Faded", "Faded five"),
      onAlbum("Faded", "Recent five"),
      onAlbum("Faded", "Faded four"),
      ...old,
    ];

    const shelf = await musicShelf(stack, [aiko, ben], songs);
    const song = (name: string) => named(shelf, songs, name);

    await playedAgo(aiko, [
      ...playsOf(song("Faded eight"), 8, days(70)),
      ...playsOf(song("Faded five"), 5, days(61)),
      ...playsOf(song("Recent five"), 5, days(59)),
      ...playsOf(song("Faded four"), 4, days(100)),
    ]);

    await playedAgo(
      ben,
      old.flatMap((love) => playsOf(song(love.name), 5, days(90))),
    );

    expect(idsOf((await shelvesOf(aiko)).forgotten)).toEqual([
      song("Faded eight"),
      song("Faded five"),
    ]);
    expect((await shelvesOf(ben)).forgotten).toHaveLength(20);
  });

  it("shows each top artist once across libraries, hottest first, at most 12", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const many = Array.from({ length: 13 }, (_, n) => `Many ${n}`);

    const first: ReadonlyArray<Song> = [
      { name: "Duo here", explicit: false, album: "Duo one", artist: "Duo" },
      { name: "Solo song", explicit: false, album: "Solo one", artist: "Solo" },
      { name: "Low song", explicit: false, album: "Low one", artist: "Low" },
      ...many.map((artist) => ({ name: `${artist} song`, explicit: false, album: artist, artist })),
    ];

    const second: ReadonlyArray<Song> = [
      { name: "Duo there", explicit: false, album: "Duo two", artist: "Duo" },
    ];

    const [here, there] = await Promise.all([
      musicShelf(stack, [aiko], first),
      musicShelf(stack, [aiko], second),
    ]);

    await playedAgo(aiko, [
      ...playsOf(named(here, first, "Duo here"), 2),
      ...playsOf(trackAt(there, 0), 2),
      ...playsOf(named(here, first, "Solo song"), 3),
      ...playsOf(named(here, first, "Low song"), 2, days(1)),
      ...many.flatMap((artist) => playsOf(named(here, first, `${artist} song`), 1, days(2))),
    ]);

    const names = (await shelvesOf(aiko)).topArtists.map((artist) => artist.name);

    expect(names).toHaveLength(12);
    expect(new Set(names).size).toBe(12);
    expect(names.slice(0, 3)).toEqual(["Duo", "Solo", "Low"]);
  });

  it("offers up to two mixes of each kind that fill 15 songs, from top artists and the hottest albums", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const songs = [
      ...songsBy("Cello", "Folk", 2003, 5),
      ...songsBy("Amp", "Rock", 1994, 20),
      ...songsBy("Brass", "Jazz", 1975, 20),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);
    const song = (name: string) => named(shelf, songs, name);

    // Cello is played most, but its 5 songs fill no mix of its artist, genre, or decade.
    await playedAgo(aiko, [
      ...[0, 1, 2, 3, 4].flatMap((n) => playsOf(song(`Cello ${n}`), 3)),
      ...[0, 5, 10, 15].flatMap((n) => playsOf(song(`Amp ${n}`), 2)),
      ...[0, 5].flatMap((n) => playsOf(song(`Brass ${n}`), 1)),
    ]);

    const shelves = await shelvesOf(aiko);

    const artistId = (name: string) =>
      must(
        shelves.topArtists.find((artist) => artist.name === name),
        `artist ${name}`,
      ).id;

    expect(shelves.topArtists.map((artist) => artist.name)).toEqual(["Cello", "Amp", "Brass"]);
    expect(shelves.mixes.map(({ kind, key, title }) => ({ kind, key, title }))).toEqual([
      { kind: "artist", key: artistId("Amp"), title: "Amp mix" },
      { kind: "genre", key: "Rock", title: "Rock mix" },
      { kind: "decade", key: "1990", title: "90s mix" },
      { kind: "artist", key: artistId("Brass"), title: "Brass mix" },
      { kind: "genre", key: "Jazz", title: "Jazz mix" },
      { kind: "decade", key: "1970", title: "70s mix" },
    ]);

    const mixes = await Promise.all(
      shelves.mixes.map(async (mix) => mixOf(aiko, mix.kind, mix.key)),
    );

    expect(mixes.map((mix) => mix.title)).toEqual(shelves.mixes.map((mix) => mix.title));
    expect(mixes.every((mix) => mix.trackIds.length >= 15 && mix.trackIds.length <= 50)).toBe(true);
    expect((await mixOf(aiko, "genre", "Folk")).trackIds).toHaveLength(5);
  });

  it("picks a mix's songs the same all day and differently the next, within the caps, only songs the caller may play", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const kid = await member(stack, "kid");
    const shelf = await musicShelf(stack, [aiko, kid], popSongs);

    await filterExplicit(stack, kid);

    const specOf = new Map<string, Song>(
      shelf.library.itemIds.map((id, n) => [id, at(popSongs, n)]),
    );

    const spec = (id: string): Song => must(specOf.get(id), `song ${id}`);
    const gone = trackAt(shelf, 1);
    const [day, nextDay] = ["2030-01-01", "2030-01-02"];

    await patchByHand(stack, "tracks", [gone], { missing: true });

    const today = await mixOf(aiko, "genre", "Pop", day);

    expect(today.title).toBe("Pop mix");
    expect(today.trackIds).toHaveLength(50);
    expect(new Set(today.trackIds).size).toBe(50);
    expect(today.trackIds.every((id) => specOf.has(id))).toBe(true);
    expect(today.trackIds).not.toContain(gone);
    expect(most(today.trackIds, (id) => spec(id).album ?? "")).toBeLessThanOrEqual(3);
    expect(most(today.trackIds, (id) => spec(id).artist ?? "")).toBeLessThanOrEqual(6);

    // A change the mix reads but does not pick by, so the query runs again rather than from cache.
    const { albumIds } = await catalogOf(stack, shelf.library.libraryId);

    await patchByHand(stack, "albums", albumIds, { addedAt: Date.now() - days(1) });

    expect(await mixOf(aiko, "genre", "Pop", day)).toEqual(today);
    expect((await mixOf(aiko, "genre", "Pop", nextDay)).trackIds).not.toEqual(today.trackIds);

    const forKid = await mixOf(kid, "genre", "Pop", day);

    expect(forKid.trackIds).toHaveLength(50);
    expect(forKid.trackIds.some((id) => spec(id).explicit)).toBe(false);

    // An artist's mix: its 15 songs on disk, then others' within the caps.
    const ofPop0 = await mixOf(aiko, "artist", await artistNamed(aiko, "Pop 0"), day);
    const others = ofPop0.trackIds.filter((id) => spec(id).artist !== "Pop 0");

    expect(ofPop0.title).toBe("Pop 0 mix");
    expect(ofPop0.trackIds).toHaveLength(50);
    expect(ofPop0.trackIds.length - others.length).toBe(15);
    expect(most(others, (id) => spec(id).album ?? "")).toBeLessThanOrEqual(3);
    expect(most(others, (id) => spec(id).artist ?? "")).toBeLessThanOrEqual(6);
  });

  it("fills an artist's mix within the caps every day beside a library with none of its genre or years", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const shelf = await musicShelf(stack, [aiko], popSongs);

    await musicShelf(stack, [aiko], songsBy("Faraway", "Rock", 1975, 10));

    const specOf = new Map<string, Song>(
      shelf.library.itemIds.map((id, n) => [id, at(popSongs, n)]),
    );

    const spec = (id: string): Song => must(specOf.get(id), `song ${id}`);
    const pop0 = await artistNamed(aiko, "Pop 0");
    const week = Array.from({ length: 7 }, (_, n) => `2030-01-0${n + 1}`);
    const mixes = await Promise.all(week.map(async (day) => mixOf(aiko, "artist", pop0, day)));

    for (const mix of mixes) {
      const others = mix.trackIds.filter((id) => spec(id).artist !== "Pop 0");

      expect(mix.trackIds).toHaveLength(50);
      expect(mix.trackIds.length - others.length).toBe(16);
      expect(most(others, (id) => spec(id).album ?? "")).toBeLessThanOrEqual(3);
      expect(most(others, (id) => spec(id).artist ?? "")).toBeLessThanOrEqual(6);
    }
  });

  it("seeds an artist's mix only from the artist's songs the caller may play", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    // The artist's songs aiko sees are Jazz from 1980; the same name has more songs, all on one
    // Metal album from 2010, in a library aiko does not see.
    const seen: ReadonlyArray<Song> = [
      ...Array.from({ length: 3 }, (_, n) => ({
        name: `Twin ${n}`,
        explicit: false,
        album: "Twin jazz",
        artist: "Twin",
        genre: "Jazz",
        year: 1980,
      })),
      ...songsBy("Sax", "Jazz", 1980, 10),
      ...songsBy("Horn", "Jazz", 1981, 10),
      ...songsBy("Riff", "Metal", 2010, 10),
      ...songsBy("Shred", "Metal", 2010, 10),
    ];

    const hidden: ReadonlyArray<Song> = Array.from({ length: 10 }, (_, n) => ({
      name: `Twin hidden ${n}`,
      explicit: false,
      album: "Twin metal",
      artist: "Twin",
      genre: "Metal",
      year: 2010,
    }));

    const shelf = await musicShelf(stack, [aiko], seen);

    await musicShelf(stack, [], hidden);

    const genreOf = new Map(shelf.library.itemIds.map((id, n) => [id, at(seen, n).genre]));
    const mix = await mixOf(aiko, "artist", await artistNamed(aiko, "Twin"));

    expect(mix.trackIds.length).toBeGreaterThan(3);
    expect(new Set(mix.trackIds.map((id) => genreOf.get(id) ?? "not seen"))).toEqual(
      new Set(["Jazz"]),
    );
  });

  it("makes an artist's mix of every song crediting them, and offers it on Home", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const songs: ReadonlyArray<Song> = Array.from({ length: 16 }, (_, n) => ({
      name: `Duet ${n}`,
      explicit: false,
      album: `Duets ${Math.floor(n / 8)}`,
      artists: ["Lead", "Guest"],
      genre: "Soul",
      year: 1999,
    }));

    const shelf = await musicShelf(stack, [aiko], songs);

    await playedAgo(
      aiko,
      shelf.library.itemIds.flatMap((id) => playsOf(id, 1)),
    );

    const shelves = await shelvesOf(aiko);

    const guest = must(
      shelves.topArtists.find((artist) => artist.name === "Guest"),
      "artist Guest",
    );

    expect(shelves.mixes.map((mix) => mix.title)).toContain("Guest mix");
    expect(new Set((await mixOf(aiko, "artist", guest.id)).trackIds)).toEqual(
      new Set(shelf.library.itemIds),
    );
  });

  it("gives a genre's mix every album of a small genre, dated or not", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    // One album with a year and 20 without, one song each.
    const songs: ReadonlyArray<Song> = [
      {
        name: "Lute dated",
        explicit: false,
        album: "Lute dated",
        artist: "Lute",
        genre: "Lute",
        year: 1990,
      },
      ...Array.from({ length: 20 }, (_, n) => ({
        name: `Lute song ${n}`,
        explicit: false,
        album: `Lute album ${n}`,
        artist: `Lute ${n}`,
        genre: "Lute",
      })),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);

    expect(new Set((await mixOf(aiko, "genre", "Lute")).trackIds)).toEqual(
      new Set(shelf.library.itemIds),
    );
  });

  it("offers a mix of what only a library past the first 24 holds, and opens it full every day", async () => {
    if (stack === undefined) return;
    const [aiko, manager] = await Promise.all([member(stack, "aiko"), member(stack, "mixer")]);

    // 29 libraries of one song from 1950, and one of 20 Polka songs from 1985.
    const libraries = await seedLibraries(stack, manager, [
      ...Array.from({ length: 29 }, (_, n) => ({
        name: `filler-${unique()}`,
        kind: "music" as const,
        items: [...songsBy(`Filler ${n}`, "Filler", 1950, 1)],
      })),
      {
        name: `polka-${unique()}`,
        kind: "music" as const,
        items: [...songsBy("Polka", "Polka", 1985, 20)],
      },
    ]);

    await Promise.all(
      libraries.map(async (library) =>
        share(manager, library.libraryId, { kind: "user", userId: aiko.userId }, "view"),
      ),
    );

    const polka = at(libraries, 29).itemIds;

    await playedAgo(aiko, playsOf(at(polka, 0), 1));

    const offered = (await shelvesOf(aiko)).mixes.map((mix) => mix.title);

    expect(offered).toEqual(expect.arrayContaining(["Polka mix", "80s mix"]));

    const month = Array.from({ length: 31 }, (_, n) => `2030-01-${String(n + 1).padStart(2, "0")}`);

    const opened = await openEach(
      month.flatMap((day) => [
        { kind: "genre", key: "Polka", day } as const,
        { kind: "decade", key: "1980", day } as const,
      ]),
      async ({ kind, key, day }) => mixOf(aiko, kind, key, day),
    );

    expect(opened.map((mix) => mix.trackIds.length)).toEqual(opened.map(() => 20));
  });

  it("opens a genre's and a decade's mix Home offers with songs every day under the explicit filter, and offers no mix of an artist the caller can play nothing of", async () => {
    if (stack === undefined) return;
    const kid = await member(stack, "kid");

    // 35 explicit one-song albums from 1990, all by Rude, and 20 clean songs on two albums of 1991.
    const songs: ReadonlyArray<Song> = [
      ...singles("Rude", "Shuffle", () => 1990, 35, true),
      ...tens("Neat", "Shuffle", 1991, 20),
    ];

    const shelf = await musicShelf(stack, [kid], songs);
    const cleanIds = shelf.library.itemIds.slice(35);
    const clean = new Set(cleanIds);

    await playedAgo(kid, [...playsOf(at(cleanIds, 0), 3), ...playsOf(trackAt(shelf, 0), 3)]);
    await filterExplicit(stack, kid);

    // Every day's genre and decade mix holds the 20 clean songs, 2027-04-11 among them.
    expect(await shortDays(kid, "Shuffle", "1990", clean)).toEqual([]);

    const shelves = await shelvesOf(kid);

    const rude = must(
      shelves.topArtists.find((artist) => artist.name === "Rude"),
      "artist Rude",
    ).id;

    const titles = shelves.mixes.map((mix) => mix.title);

    expect(shelves.topArtists.map((artist) => artist.name)).toEqual(
      expect.arrayContaining(["Rude", "Neat"]),
    );
    expect(titles).toEqual(expect.arrayContaining(["Neat mix", "Shuffle mix", "90s mix"]));
    expect(titles).not.toContain("Rude mix");
    expect((await mixOf(kid, "artist", rude)).trackIds).toEqual([]);
  });

  it("opens a genre's and a decade's mix with the songs Home offered it by on days the day's albums hold none the caller may play", async () => {
    if (stack === undefined) return;
    const kid = await member(stack, "kid");

    // 20 clean songs on two albums from 1990, the first albums of the genre and the decade, then
    // 200 explicit one-song albums over 1991 to 1999 that most days' starting points land among.
    const songs: ReadonlyArray<Song> = [
      ...tens("Early", "Sparse", 1990, 20),
      ...singles("Late", "Sparse", (n) => 1991 + (n % 9), 200, true),
    ];

    const shelf = await musicShelf(stack, [kid], songs);
    const clean = new Set(shelf.library.itemIds.slice(0, 20));

    await playedAgo(kid, playsOf(trackAt(shelf, 0), 3));
    await filterExplicit(stack, kid);

    expect(await shortDays(kid, "Sparse", "1990", clean)).toEqual([]);
    expect((await shelvesOf(kid)).mixes.map((mix) => mix.title)).toEqual(
      expect.arrayContaining(["Sparse mix", "90s mix"]),
    );
  });

  it("spreads an artist's own songs in their mix over the artist's albums in turn, outside the caps", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    // Quad has four albums of ten songs and Solo one album of nine, beside 20 albums of five songs
    // by 20 other artists, all Swing from 1960.
    const songs: ReadonlyArray<Song> = [
      ...tens("Quad", "Swing", 1960, 40),
      ...Array.from({ length: 9 }, (_, n) => ({
        name: `Solo ${n}`,
        explicit: false,
        album: "Solo album",
        artist: "Solo",
        genre: "Swing",
        year: 1960,
      })),
      ...Array.from({ length: 20 }, (_, n) => songsBy(`Band ${n}`, "Swing", 1960, 5)).flat(),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);

    const specOf = new Map<string, Song>(shelf.library.itemIds.map((id, n) => [id, at(songs, n)]));

    const spec = (id: string): Song => must(specOf.get(id), `song ${id}`);
    const [quad, solo] = await Promise.all([artistNamed(aiko, "Quad"), artistNamed(aiko, "Solo")]);
    const week = daysFrom2027(7);

    const quadMixes = await Promise.all(week.map(async (day) => mixOf(aiko, "artist", quad, day)));

    for (const mix of quadMixes) {
      const own = mix.trackIds.filter((id) => spec(id).artist === "Quad");
      const others = mix.trackIds.filter((id) => spec(id).artist !== "Quad");
      const perAlbum = [...countsBy(own, (id) => spec(id).album ?? "").values()];

      expect(mix.trackIds).toHaveLength(50);
      expect(own).toHaveLength(25);
      expect(perAlbum).toHaveLength(4);
      expect(Math.max(...perAlbum) - Math.min(...perAlbum)).toBeLessThanOrEqual(1);
      expect(most(others, (id) => spec(id).album ?? "")).toBeLessThanOrEqual(3);
      expect(most(others, (id) => spec(id).artist ?? "")).toBeLessThanOrEqual(6);
    }

    const soloMix = await mixOf(aiko, "artist", solo, at(week, 0));
    const soloOwn = soloMix.trackIds.filter((id) => spec(id).artist === "Solo");

    expect(soloMix.trackIds).toHaveLength(50);
    expect(soloOwn).toHaveLength(9);
    expect(
      most(
        soloMix.trackIds.filter((id) => spec(id).artist !== "Solo"),
        (id) => spec(id).album ?? "",
      ),
    ).toBeLessThanOrEqual(3);
  });

  it("refuses a day that is not on the calendar, and answers a genre or decade with nothing to play with no songs", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    await musicShelf(stack, [aiko], songsBy("Leap", "Leap", 1990, 5));

    expect(await refusal(mixOf(aiko, "genre", "Leap", "2027-02-30"))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "genre", "Leap", "2027-99-99"))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "genre", "Leap", "2027-00-10"))).toBe("invalid_args");
    expect((await mixOf(aiko, "genre", "Leap", "2028-02-29")).trackIds).toHaveLength(5);
    expect(await mixOf(aiko, "genre", "No such genre", "2027-04-01")).toEqual({
      title: "No such genre mix",
      trackIds: [],
    });
    expect(await mixOf(aiko, "decade", "1880", "2027-04-01")).toEqual({
      title: "1880s mix",
      trackIds: [],
    });
  });

  it("refuses a mix it cannot name, and an artist the caller does not see", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const hidden = await musicShelf(stack, [], [onAlbum("Hidden", "Hidden song")]);
    const [hiddenArtist] = (await catalogOf(stack, hidden.library.libraryId)).artistIds;

    expect(await refusal(mixOf(aiko, "genre", "Pop", "2026-1-1"))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "decade", "1995"))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "genre", ""))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "genre", "   "))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "decade", "990"))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "decade", "-010"))).toBe("invalid_args");
    expect(await refusal(mixOf(aiko, "artist", "not an id"))).toBe("not_found");
    expect(await refusal(mixOf(aiko, "artist", must(hiddenArtist, "hidden artist")))).toBe(
      "not_found",
    );
    expect((await mixOf(aiko, "genre", "Nothing here")).trackIds).toEqual([]);
  });

  it("offers a mix of albums from the year 999 by a key that opens it full every day", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const genre = `Ancient ${unique()}`;

    const songs: ReadonlyArray<Song> = [
      ...cleanAlbum("Scop", "Scop first", genre, 999, 8),
      ...cleanAlbum("Scop", "Scop second", genre, 999, 7),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);

    await playedAgo(aiko, playsOf(trackAt(shelf, 0), 3));

    const { mixes } = await shelvesOf(aiko);

    const decade = must(
      mixes.find((mix) => mix.kind === "decade"),
      "decade mix",
    );

    expect({ key: decade.key, title: decade.title }).toEqual({ key: "0990", title: "990s mix" });

    const opened = await Promise.all(
      daysFrom2027(7).map(async (day) => mixOf(aiko, decade.kind, decade.key, day)),
    );

    expect(opened.map((mix) => mix.trackIds.length)).toEqual(opened.map(() => 15));
    expect(await openedOffers(aiko, daysFrom2027(7))).toEqual({
      offered: mixes.map((mix) => mix.title),
      short: [],
    });
  });

  it("offers no genre mix of a blank genre tag from a scan, and opens every mix it does offer", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "blank-admin", "admin");
    const aiko = await member(stack, "aiko");
    const library = await musicLibrary(admin, `Blank ${unique()}`);
    const lease = await claimScan(stack, library.scanJobId);
    const root = must(library.roots[0], "library folder");

    // 15 songs tagged with an empty genre on two albums, and 15 tagged with spaces on two more.
    const tracks = Array.from({ length: 30 }, (_, n) =>
      musicTrack(`${root}/Blank ${Math.floor(n / 8)}/Blank ${n}.flac`, 1000, 0, {
        artist: "Blank",
        genre: n < 15 ? "" : "   ",
        year: 1980,
      }),
    );

    await upsertAll(stack, lease, tracks);
    await finishScan(stack, lease);
    await share(admin, library.libraryId, { kind: "user", userId: aiko.userId }, "view");

    const played = await trackIdsAt(stack, library.libraryId, [
      at(tracks, 0).path,
      at(tracks, 16).path,
    ]);

    await playedAgo(
      aiko,
      played.flatMap((id) => playsOf(must(id ?? undefined, "scanned song"), 3)),
    );

    const { offered, short } = await openedOffers(aiko, daysFrom2027(7));

    expect(offered).toEqual(["Blank mix", "80s mix"]);
    expect(short).toEqual([]);
  });

  it("offers no decade mix of albums a scan dated negative zero, and opens every mix it offers", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "zero-admin", "admin");
    const aiko = await member(stack, "aiko");
    const library = await musicLibrary(admin, `Zero ${unique()}`);
    const lease = await claimScan(stack, library.scanJobId);
    const root = must(library.roots[0], "library folder");

    // Two albums of 10 and 5 songs dated -0, which the index sorts before the decade from 0.
    const tracks = Array.from({ length: 15 }, (_, n) =>
      musicTrack(`${root}/Zero ${n < 10 ? 0 : 1}/Zero ${n}.flac`, 1000, 0, {
        artist: "Zero",
        genre: "Zero",
        year: -0,
      }),
    );

    await upsertAll(stack, lease, tracks);
    await finishScan(stack, lease);
    await share(admin, library.libraryId, { kind: "user", userId: aiko.userId }, "view");

    const played = await trackIdsAt(stack, library.libraryId, [
      at(tracks, 0).path,
      at(tracks, 10).path,
    ]);

    const years = await Promise.all(
      played.map(async (id) => {
        const track = await aiko.signedIn.client.query(api.music.tracks.get, {
          trackId: must(id ?? undefined, "scanned song"),
        });

        const { album } = await aiko.signedIn.client.query(api.music.albums.get, {
          albumId: track.albumId,
        });

        return album.year;
      }),
    );

    expect(years.map((year) => Object.is(year, -0))).toEqual([true, true]);

    await playedAgo(aiko, playsOf(must(played[0] ?? undefined, "scanned song"), 3));

    const { mixes } = await shelvesOf(aiko);

    expect(mixes.filter((mix) => mix.kind === "decade")).toEqual([]);
    expect(await openedOffers(aiko, daysFrom2027(7))).toEqual({
      offered: mixes.map((mix) => mix.title),
      short: [],
    });
  });

  it("offers a mix of 15 songs from the years 0 to 9 as 0000, and opens it full", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const genre = `First ${unique()}`;

    const songs: ReadonlyArray<Song> = [
      ...cleanAlbum("Naught", "Naught zero", genre, 0, 5),
      ...cleanAlbum("Naught", "Naught five", genre, 5, 5),
      ...cleanAlbum("Naught", "Naught nine", genre, 9, 5),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);

    await playedAgo(aiko, playsOf(trackAt(shelf, 0), 3));

    const { mixes } = await shelvesOf(aiko);

    const decade = must(
      mixes.find((mix) => mix.kind === "decade"),
      "decade mix",
    );

    expect({ key: decade.key, title: decade.title }).toEqual({ key: "0000", title: "0s mix" });
    expect(await openedOffers(aiko, daysFrom2027(7))).toEqual({
      offered: mixes.map((mix) => mix.title),
      short: [],
    });
  });

  it("opens an artist's mix with one of the artist's own songs on every day", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    // Lead has one album of 5 songs, beside 20 albums of five songs by 20 other artists, all Lute
    // from 1970, so the mix fills 45 of its 50 songs with others.
    const songs: ReadonlyArray<Song> = [
      ...songsBy("Lead", "Lute", 1970, 5),
      ...Array.from({ length: 20 }, (_, n) => songsBy(`Lute band ${n}`, "Lute", 1970, 5)).flat(),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);
    const lead = new Set(shelf.library.itemIds.slice(0, 5));
    const leadId = await artistNamed(aiko, "Lead");
    const month = daysFrom2027(30);

    const opened = await openEach(month, async (day) => ({
      day,
      first: await mixOf(aiko, "artist", leadId, day),
      again: await mixOf(aiko, "artist", leadId, day),
    }));

    expect(
      opened
        .filter(({ first }) => !lead.has(must(first.trackIds[0], "first song")))
        .map(({ day }) => day),
    ).toEqual([]);
    expect(
      opened.every(({ first, again }) => first.trackIds.join() === again.trackIds.join()),
    ).toBe(true);
    expect(opened.map(({ first }) => first.trackIds.length)).toEqual(month.map(() => 50));
    expect(opened.map(({ first }) => first.trackIds.filter((id) => lead.has(id)).length)).toEqual(
      month.map(() => 5),
    );
  });

  it("decides every row as it reads it: a kid's filter, an unshared library, and a guest", async () => {
    if (stack === undefined) return;
    const maker = await member(stack, "link-maker", "admin");
    const [aiko, kid] = await Promise.all([member(stack, "aiko"), member(stack, "kid")]);

    const songs: ReadonlyArray<Song> = [
      { name: "Clean", explicit: false, album: "Mixed", artist: "Mixer" },
      { name: "Dirty", explicit: true, album: "Mixed", artist: "Mixer" },
      { name: "Dirty old", explicit: true, album: "Mixed", artist: "Mixer" },
      ...Array.from({ length: 16 }, (_, n) => ({
        name: `Mixer ${n}`,
        explicit: false,
        album: "Mixer more",
        artist: "Mixer",
      })),
    ];

    const shelf = await musicShelf(stack, [aiko, kid], songs, maker);
    const song = (name: string) => named(shelf, songs, name);

    const plays = [
      ...playsOf(song("Clean"), 3),
      ...playsOf(song("Dirty"), 3),
      ...playsOf(song("Dirty old"), 5, days(90)),
    ];

    await Promise.all([playedAgo(kid, plays), playedAgo(aiko, plays)]);

    const before = await shelvesOf(kid);

    expect(idsOf(before.onRepeat)).toEqual(expect.arrayContaining([song("Clean"), song("Dirty")]));
    expect(idsOf(before.forgotten)).toEqual([song("Dirty old")]);

    await filterExplicit(stack, kid);

    const after = await shelvesOf(kid);
    const mixer = at(after.topArtists, 0);

    expect(idsOf(after.onRepeat)).toEqual([song("Clean")]);
    expect(after.forgotten).toEqual([]);
    expect(after.quickPicks.map((album) => album.title)).toEqual(["Mixed"]);
    expect(after.mixes.map((mix) => mix.title)).toEqual(["Mixer mix"]);

    const kidMix = await mixOf(kid, "artist", mixer.id);

    expect(kidMix.trackIds).toHaveLength(17);
    expect(kidMix.trackIds).not.toContain(song("Dirty"));
    expect(kidMix.trackIds).not.toContain(song("Dirty old"));

    const shown = await shelvesOf(aiko);

    expect(shown.quickPicks).toHaveLength(1);
    expect(shown.topArtists).toHaveLength(1);

    await unshare(shelf.manager, shelf.library.libraryId, { kind: "user", userId: aiko.userId });

    expect(await shelvesOf(aiko)).toEqual({
      quickPicks: [],
      onRepeat: [],
      topArtists: [],
      forgotten: [],
      neverPlayed: [],
      mixes: [],
    });
    expect(await refusal(mixOf(aiko, "artist", mixer.id))).toBe("not_found");

    const albumId = must((await albumsByTitle(kid)).get("Mixed"), "album Mixed");

    const guest = await guestOf(stack, shelf.manager, {
      domain: "music",
      ref: { type: "album", id: albumId },
    });

    expect(await refusal(guest.signedIn.client.query(api.music.library.personal, {}))).toBe(
      "forbidden",
    );
    expect(
      await refusal(
        guest.signedIn.client.query(api.music.library.mix, {
          kind: "genre",
          key: "Pop",
          day: dayOf(),
        }),
      ),
    ).toBe("forbidden");
  });

  it(
    "opens a genre's and a decade's mix Home offers with at least 15 songs every day beside 180 albums of wide songs the caller may not play",
    { timeout: 900_000 },
    async () => {
      if (stack === undefined) return;
      const { genre, offered, short } = await wideOpenings(stack, 180);

      expect(offered).toEqual(expect.arrayContaining([`${genre} mix`, "90s mix"]));
      expect(short).toEqual([]);
    },
  );

  it(
    "opens a genre's and a decade's mix Home offers with at least 15 songs every day beside 64 albums of wide songs the caller may not play",
    { timeout: 900_000 },
    async () => {
      if (stack === undefined) return;
      const { genre, offered, short } = await wideOpenings(stack, 64);

      expect(offered).toEqual(expect.arrayContaining([`${genre} mix`, "90s mix"]));
      expect(short).toEqual([]);
    },
  );

  it(
    "opens every mix Home offers with at least 15 songs on every day, whatever catalog surrounds it",
    { timeout: 900_000 },
    async () => {
      if (stack === undefined) return;
      const u = unique();

      const catalogs: ReadonlyArray<Catalog> = [
        {
          name: "wide albums the caller may not play between theirs",
          libraries: [
            Array.from({ length: 10 }, (_, year) => [
              ...cleanAlbum(`Between ${u}`, `Between ${u} ${year}`, `Between ${u}`, 1980 + year, 5),
              ...explicitTens(`Rude between ${u} ${year}`, `Between ${u}`, () => 1980 + year, 2),
            ]).flat(),
          ],
          wide: isExplicit,
          played: [`Between ${u} 0 0`],
        },
        {
          name: "wide albums the caller may not play before theirs",
          libraries: [
            [
              ...singles(`Before ${u}`, `Before ${u}`, () => 1960, 40, true),
              ...tens(`Neat before ${u}`, `Before ${u}`, 1961, 20),
            ],
          ],
          wide: isExplicit,
          played: [`Neat before ${u} 0`],
        },
        {
          name: "wide albums the caller may not play after theirs",
          libraries: [
            [
              ...tens(`Early ${u}`, `After ${u}`, 1950, 20),
              ...explicitTens(`Late ${u}`, `After ${u}`, (n) => 1951 + (n % 9), 60),
            ],
          ],
          wide: isExplicit,
          played: [`Early ${u} 0`],
        },
        {
          name: "36 libraries, each with three songs the caller may play and ten they may not",
          libraries: Array.from({ length: 36 }, (_, n) => [
            ...cleanAlbum(`Spread ${u}`, `Spread ${u} ${n}`, `Spread ${u}`, 1990 + (n % 10), 3),
            ...explicitTens(`Rude spread ${u} ${n}`, `Spread ${u}`, () => 1990 + (n % 10), 1),
          ]),
          wide: isExplicit,
          played: [`Spread ${u} 0 0`],
        },
        {
          name: "an artist with six songs the caller may play, among wide albums of their genre",
          libraries: [
            [
              ...cleanAlbum(`Lone ${u}`, `Lone ${u}`, `Lone ${u}`, 2000, 6),
              ...Array.from({ length: 10 }, (_, n) => ({
                name: `Lone ${u} rude ${n}`,
                explicit: true,
                album: `Lone ${u} rude`,
                artist: `Lone ${u}`,
                genre: `Lone ${u}`,
                year: 2000,
              })),
              // Home reads 80 songs of a mix, and the albums of a year in a random order. With three
              // songs to a clean album, 15 are among them in every order.
              ...Array.from({ length: 30 }, (_, n) =>
                n % 2 === 0
                  ? explicitTens(`Other ${u} ${n}`, `Lone ${u}`, () => 1998 + (n % 5), 1)
                  : cleanAlbum(
                      `Other ${u} ${n}`,
                      `Other ${u} ${n}`,
                      `Lone ${u}`,
                      1998 + (n % 5),
                      3,
                    ),
              ).flat(),
            ],
          ],
          wide: isExplicit,
          played: [`Lone ${u} 0`],
        },
      ];

      const results = await inOrder(catalogs, async (catalog) =>
        openedOffersOf(stack, catalog, daysFrom2027(45)),
      );

      expect(results.filter(({ offered }) => offered.length === 0).map(({ name }) => name)).toEqual(
        [],
      );
      expect(
        results.flatMap(({ name, short }) => short.map((opening) => ({ name, ...opening }))),
      ).toEqual([]);
    },
  );

  it("leaves an artist's mix and its Home offer alone when libraries the caller cannot see hold artists of the same name", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const name = `Namesake ${unique()}`;
    const day = "2031-03-01";

    const songs: ReadonlyArray<Song> = Array.from({ length: 20 }, (_, n) => ({
      name: `${name} ${n}`,
      explicit: false,
      album: `${name} album`,
      artist: name,
    }));

    const shelf = await musicShelf(stack, [aiko], songs);

    await playedAgo(aiko, playsOf(trackAt(shelf, 0), 3));

    const artist = await artistNamed(aiko, name);

    const seen = async () => ({
      offered: (await shelvesOf(aiko)).mixes.map((mix) => mix.title),
      mix: await mixOf(aiko, "artist", artist, day),
    });

    const before = await seen();

    expect(before.offered).toEqual([`${name} mix`]);
    expect(new Set(before.mix.trackIds)).toEqual(new Set(shelf.library.itemIds));

    // Six libraries aiko does not see, each with one song by an artist of the same name.
    await inOrder(
      Array.from({ length: 6 }, (_, n) => n),
      async (n) =>
        musicShelf(
          stack,
          [],
          [
            {
              name: `${name} hidden ${n}`,
              explicit: false,
              album: `${name} hidden ${n}`,
              artist: name,
            },
          ],
        ),
    );

    expect(await seen()).toEqual(before);
  });

  it("completes an artist's mix with more of the artist's own songs, album by album in turn, when other songs run short", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const [quad, solo] = [`Quartet ${unique()}`, `Single ${unique()}`];

    // Four albums of 20 songs by one artist and one of 40 by another, with no genre or year to
    // fill a mix from.
    const songs: ReadonlyArray<Song> = [
      ...Array.from({ length: 80 }, (_, n) => ({
        name: `${quad} ${n}`,
        explicit: false,
        album: `${quad} album ${Math.floor(n / 20)}`,
        artist: quad,
      })),
      ...Array.from({ length: 40 }, (_, n) => ({
        name: `${solo} ${n}`,
        explicit: false,
        album: `${solo} album`,
        artist: solo,
      })),
    ];

    const shelf = await musicShelf(stack, [aiko], songs);

    const albumOf = new Map<string, string>(
      shelf.library.itemIds.map((id, n) => [id, at(songs, n).album ?? ""]),
    );

    const [quadId, soloId] = await Promise.all([artistNamed(aiko, quad), artistNamed(aiko, solo)]);
    const week = daysFrom2027(7);

    const quadMixes = await Promise.all(
      week.map(async (day) => mixOf(aiko, "artist", quadId, day)),
    );

    for (const mix of quadMixes) {
      const perAlbum = [...countsBy(mix.trackIds, (id) => albumOf.get(id) ?? "").values()];

      expect(mix.trackIds).toHaveLength(50);
      expect(new Set(mix.trackIds).size).toBe(50);
      expect(perAlbum.toSorted((left, right) => left - right)).toEqual([12, 12, 13, 13]);
    }

    const soloMix = await mixOf(aiko, "artist", soloId, at(week, 0));

    expect(new Set(soloMix.trackIds)).toEqual(new Set(shelf.library.itemIds.slice(80)));
  });
});
