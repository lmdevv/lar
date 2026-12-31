import type { FunctionReturnType } from "convex/server";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { logMark, runFunction, usageSince } from "../admin";
import { eventually } from "../core/jobs/driver";
import { member } from "../devices";
import type { Member } from "../devices";
import { seedLibraries, share, unshare } from "../probe";
import type { Song } from "../probe";
import { refusal, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import {
  TrackId,
  claimScan,
  finishScan,
  markMissing,
  musicLibrary,
  purgePage,
  setFoldersQuietly,
  upsert,
  upsertAll,
} from "./catalog";
import { musicTrack } from "./scanned";
import type { ScannedTrack } from "./scanned";
import { allPages, at, explicitKid, musicShelf } from "./shelf";
import { dayOf, playedAgo, playsOf } from "./stats";

const stack = coreStackFromEnvFile();

/** Convex's per-call limits (ADR 0013). */
const READS_MAX = 32_000;

const READ_BYTES_MAX = 16 * 1024 * 1024;

type Genre = FunctionReturnType<typeof api.music.genres.get>;

/** Every genre `who` sees, in list order, read `numItems` a page. */
const genresOf = async (who: Member, numItems = 100): Promise<ReadonlyArray<Genre>> =>
  (
    await allPages((cursor) =>
      who.signedIn.client.query(api.music.genres.list, { paginationOpts: { numItems, cursor } }),
    )
  ).rows;

/** Each genre `who` sees with its album count, in list order. */
const countsOf = async (who: Member, numItems?: number) =>
  (await genresOf(who, numItems)).map(({ name, albumCount }) => [name, albumCount]);

const genreOf = (who: Member, genre: string) =>
  who.signedIn.client.query(api.music.genres.get, { genre });

const albumPages = (who: Member, genre: string, numItems = 50) =>
  allPages((cursor) =>
    who.signedIn.client.query(api.music.genres.albums, {
      genre,
      paginationOpts: { numItems, cursor },
    }),
  );

/** The titles of a genre's albums as `who` sees them, in page order. */
const albumsIn = async (who: Member, genre: string, numItems?: number) =>
  (await albumPages(who, genre, numItems)).rows.map((album) => album.title);

const mixOf = async (who: Member, genre: string): Promise<ReadonlySet<string>> =>
  new Set(
    (
      await who.signedIn.client.query(api.music.library.mix, {
        kind: "genre",
        key: genre,
        day: dayOf(),
      })
    ).trackIds,
  );

/** A song alone on the album `album` of `genre`. */
const songOn = (album: string, genre: string | undefined, fields: Partial<Song> = {}): Song => {
  const song: Song = { name: `${album} song`, explicit: false, album, ...fields };

  return genre === undefined ? song : { ...song, genre };
};

/** A scan held on a new music library of a new admin's. */
const heldScan = async (core: CoreStack, name: string) => {
  const admin = await member(core, "genre-admin", "admin");
  const { libraryId, scanJobId, roots } = await musicLibrary(admin, name);

  return { admin, libraryId, root: at(roots, 0), lease: await claimScan(core, scanJobId) };
};

const file = (
  root: string,
  album: string,
  genre: string | undefined,
  fields: Partial<ScannedTrack> = {},
): ScannedTrack => {
  const track = musicTrack(`${root}/${album}/1.flac`, 1000, 1, { album, ...fields });

  return genre === undefined ? track : { ...track, genre };
};

/** Albums as the release before genres were counted stored them. */
const seedUncounted = (
  core: CoreStack,
  libraryId: Id<"libraries">,
  folder: string,
  albums: ReadonlyArray<{
    readonly album: string;
    readonly genre?: string;
    readonly explicit?: boolean;
  }>,
) =>
  runFunction(
    core,
    internal.music.creditsProbe.seedBeforeCredits,
    {
      libraryId,
      tracks: albums.map((one, n) => ({
        path: `${folder}/old-${n}.flac`,
        title: `Old ${n}`,
        artist: "Artist",
        ...one,
      })),
    },
    Schema.Array(TrackId),
  );

const catchUp = (core: CoreStack) =>
  runFunction(core, internal.music.genreShelves.catchUp, {}, Schema.Null);

/** Waits for the catch-up to list `counts` for `who`, as it files one page after another. */
const caughtUp = async (
  core: CoreStack,
  who: Member,
  counts: ReadonlyArray<ReadonlyArray<string | number>>,
): Promise<void> => {
  await catchUp(core);

  await eventually("the genres of an older release", async () =>
    JSON.stringify(await countsOf(who)) === JSON.stringify(counts) ? counts : null,
  );
};

describe.skipIf(stack === undefined)("music genres", { timeout: 240_000 }, () => {
  it("lists each genre once by name, whatever its spelling, and leaves out albums with none", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "genre-aiko");

    await musicShelf(
      stack,
      [aiko],
      [
        songOn("First", "Hip Hop", { year: 2001 }),
        songOn("Second", " hip  HOP ", { year: 2003 }),
        songOn("Third", "Rock/Pop", { year: 2002 }),
        songOn("Fourth", "Me\u0301tal"),
        songOn("Fifth", "MÉTAL"),
        songOn("Sixth", undefined),
        songOn("Seventh", "   "),
      ],
    );

    expect(await countsOf(aiko)).toEqual([
      ["Hip Hop", 2],
      ["Métal", 2],
      ["Rock/Pop", 1],
    ]);

    expect(await albumsIn(aiko, "HIP HOP")).toEqual(["Second", "First"]);
    expect(await genreOf(aiko, "hip hop")).toMatchObject({ name: "Hip Hop", albumCount: 2 });
    expect((await mixOf(aiko, "hip hop")).size).toBe(2);
    expect(await refusal(genreOf(aiko, "  "))).toBe("not_found");
    expect(await refusal(genreOf(aiko, "Rock"))).toBe("not_found");
  });

  it("adds a genre's albums across the libraries the caller sees, and only those", async () => {
    if (stack === undefined) return;

    const [manager, aiko] = await Promise.all([
      member(stack, "genre-manager"),
      member(stack, "genre-aiko"),
    ]);

    const open = await musicShelf(
      stack,
      [aiko],
      [songOn("Open jazz", "Jazz", { year: 1999 }), songOn("Open folk", "Folk")],
      manager,
    );

    const closed = await musicShelf(
      stack,
      [],
      [songOn("Closed jazz", "JAZZ", { year: 2005 }), songOn("Closed secret", "Secret")],
      manager,
    );

    expect(await countsOf(manager)).toEqual([
      ["Folk", 1],
      ["Jazz", 2],
      ["Secret", 1],
    ]);
    expect(await countsOf(aiko)).toEqual([
      ["Folk", 1],
      ["Jazz", 1],
    ]);
    expect(await albumsIn(aiko, "jazz")).toEqual(["Open jazz"]);
    expect(await mixOf(aiko, "jazz")).toEqual(new Set([at(open.library.itemIds, 0)]));

    // A genre the caller may not see reads as one nobody has.
    const failures = await Promise.allSettled([
      genreOf(aiko, "Secret"),
      genreOf(aiko, "Nothing at all"),
      albumPages(aiko, "Secret"),
      albumPages(aiko, "Nothing at all"),
    ]);

    const said = failures.map((one) =>
      one.status === "rejected" && one.reason instanceof Error
        ? one.reason.message.replace(/\[Request ID: \w+\]/u, "")
        : "answered",
    );

    expect(said[0]).toContain("not_found");
    expect(said[0]).toBe(said[1]);
    expect(said[2]).toBe(said[3]);

    const everyone = { kind: "user", userId: aiko.userId } as const;

    await share(manager, closed.library.libraryId, everyone, "view");
    expect(await albumsIn(aiko, "jazz")).toEqual(["Closed jazz", "Open jazz"]);
    expect(await genreOf(aiko, "Secret")).toMatchObject({ albumCount: 1 });

    await unshare(manager, open.library.libraryId, everyone);
    expect(await countsOf(aiko)).toEqual([
      ["JAZZ", 1],
      ["Secret", 1],
    ]);
  });

  it("hides from a filtered person every album whose songs are all explicit", async () => {
    if (stack === undefined) return;
    const kid = await explicitKid(stack, "genre-kid");

    const { manager, library } = await musicShelf(
      stack,
      [kid],
      [
        songOn("Loud", "Rap", { explicit: true, year: 2010 }),
        songOn("Mixed", "Rap", { explicit: true, year: 2009 }),
        { name: "Clean one", explicit: false, album: "Mixed", genre: "Rap" },
        songOn("Only loud", "Drill", { explicit: true }),
      ],
    );

    expect(await countsOf(manager)).toEqual([
      ["Drill", 1],
      ["Rap", 2],
    ]);
    expect(await countsOf(kid)).toEqual([["Rap", 1]]);
    expect(await countsOf(kid, 1)).toEqual([["Rap", 1]]);
    expect(await albumsIn(kid, "rap")).toEqual(["Mixed"]);
    expect(await refusal(genreOf(kid, "Drill"))).toBe("not_found");

    // The mix covers what the page shows, so a genre with one song for them never opens empty.
    expect(await mixOf(kid, "RAP")).toEqual(new Set([at(library.itemIds, 2)]));
    expect(await mixOf(kid, "Drill")).toEqual(new Set());
    expect((await mixOf(manager, "RAP")).size).toBe(3);
  });

  it("follows albums as their songs leave the disk, return, and change their tags", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, root, lease } = await heldScan(stack, "Genres that move");
    const soul = file(root, "Soul album", "Soul");
    const funk = file(root, "Funk album", "Funk");
    const plain = file(root, "Plain album", undefined);

    await upsertAll(stack, lease, [soul, funk, plain]);
    expect(await countsOf(admin)).toEqual([
      ["Funk", 1],
      ["Soul", 1],
    ]);

    // Reading the same files again counts nothing twice.
    await upsertAll(stack, lease, [soul, funk, plain]);
    expect(await countsOf(admin)).toEqual([
      ["Funk", 1],
      ["Soul", 1],
    ]);

    await markMissing(stack, lease, [soul.path]);
    expect(await countsOf(admin)).toEqual([["Funk", 1]]);
    expect(await refusal(genreOf(admin, "Soul"))).toBe("not_found");

    await upsert(stack, lease, [soul]);
    expect(await genreOf(admin, "Soul")).toMatchObject({ albumCount: 1 });

    // Its one song moves to another album, of another genre, and an album gets its first genre.
    await upsertAll(stack, lease, [
      { ...file(root, "Blues album", "Blues"), path: funk.path, size: 2000 },
      { ...plain, size: 2000, genre: "soul" },
    ]);
    expect(await countsOf(admin)).toEqual([
      ["Blues", 1],
      ["Soul", 2],
    ]);

    // An album whose one clean song turns explicit leaves the genre of a filtered person.
    const kid = await explicitKid(stack, "genre-moving-kid");

    await share(admin, libraryId, { kind: "user", userId: kid.userId }, "view");
    expect(await countsOf(kid)).toEqual([
      ["Blues", 1],
      ["Soul", 2],
    ]);
    await upsert(stack, lease, [{ ...soul, size: 3000, explicit: true }]);
    expect(await countsOf(kid)).toEqual([
      ["Blues", 1],
      ["Soul", 1],
    ]);
    expect(await genreOf(admin, "Soul")).toMatchObject({ albumCount: 2 });
    await finishScan(stack, lease);
  });

  it("answers up to three covers of a genre's newest albums, each once", async () => {
    if (stack === undefined) return;
    const { admin, root, lease } = await heldScan(stack, "Genre covers");

    const hashes = Array.from(
      { length: 4 },
      () => `${crypto.randomUUID().replaceAll("-", "")}${"0".repeat(32)}`,
    );

    await upsertAll(
      stack,
      lease,
      [0, 0, 1, 2, 3].map((n, index) =>
        file(root, `Cover ${index}`, "Covers", { artHash: at(hashes, n), year: 2020 - index }),
      ),
    );
    await upsertAll(stack, lease, [file(root, "Bare", "Bare")]);

    const { artUrls } = await genreOf(admin, "Covers");

    expect(artUrls).toHaveLength(3);
    expect(artUrls.map((url) => hashes.findIndex((hash) => url.includes(hash)))).toEqual([0, 1, 2]);
    expect((await genreOf(admin, "Bare")).artUrls).toEqual([]);
    await finishScan(stack, lease);
  });

  it("pages genres and their albums without skipping or repeating one", async () => {
    if (stack === undefined) return;

    const [manager, aiko] = await Promise.all([
      member(stack, "genre-manager"),
      member(stack, "genre-aiko"),
    ]);

    // Two libraries that hold different genres, some in both, and albums that share years.
    const libraries = await seedLibraries(
      stack,
      manager,
      [0, 1].map((library) => ({
        name: `paged-${unique()}`,
        kind: "music" as const,
        items: Array.from({ length: 40 }, (_, n) =>
          songOn(
            `Album ${library} ${n}`,
            n % 2 === 0 ? "Shared" : `Genre ${n % (7 + library)}`,
            n % 5 === 0 ? {} : { year: 1990 + (n % 6) },
          ),
        ),
      })),
    );

    await Promise.all(
      libraries.map(async ({ libraryId }) =>
        share(manager, libraryId, { kind: "user", userId: aiko.userId }, "view"),
      ),
    );

    const whole = await countsOf(aiko);

    expect(whole.map(([name]) => name)).toEqual(
      whole.map(([name]) => String(name)).toSorted((one, other) => one.localeCompare(other)),
    );
    expect(whole.reduce((sum, [, count]) => sum + Number(count), 0)).toBe(80);
    expect(await countsOf(aiko, 1)).toEqual(whole);
    expect(await countsOf(aiko, 3)).toEqual(whole);

    const shared = await albumPages(aiko, "shared");

    expect(shared.rows).toHaveLength(40);
    expect(new Set(shared.rows.map((album) => album.id)).size).toBe(40);

    const years = shared.rows.map((album) => album.year ?? 0);

    expect(years).toEqual(years.toSorted((one, other) => other - one));
    expect((await albumPages(aiko, "shared", 7)).rows).toEqual(shared.rows);

    // A page read again up to its own end holds the same rows.
    const { client } = aiko.signedIn;

    const [first, firstAlbums] = await Promise.all([
      client.query(api.music.genres.list, { paginationOpts: { numItems: 3, cursor: null } }),
      client.query(api.music.genres.albums, {
        genre: "Shared",
        paginationOpts: { numItems: 7, cursor: null },
      }),
    ]);

    const [again, againAlbums] = await Promise.all([
      client.query(api.music.genres.list, {
        paginationOpts: { numItems: 3, cursor: null, endCursor: first.continueCursor },
      }),
      client.query(api.music.genres.albums, {
        genre: "Shared",
        paginationOpts: { numItems: 7, cursor: null, endCursor: firstAlbums.continueCursor },
      }),
    ]);

    expect(again.page).toEqual(first.page);
    expect(againAlbums.page).toEqual(firstAlbums.page);
  });

  it("removes a purged library's genres", async () => {
    if (stack === undefined) return;
    const core = stack;

    const purge = async (
      libraryId: Id<"libraries">,
      stage: "tracks" | "rest",
      cursor: string | null = null,
    ): Promise<void> => {
      const page = await purgePage(core, libraryId, stage, cursor);

      if (page.more) await purge(libraryId, stage, page.cursor);
    };

    const filled = async () => {
      const { admin, libraryId, root, lease } = await heldScan(core, "Purged genres");

      await upsertAll(
        core,
        lease,
        Array.from({ length: 12 }, (_, n) => file(root, `Album ${n}`, `Genre ${n % 4}`)),
      );
      await finishScan(core, lease);
      expect(await countsOf(admin)).toHaveLength(4);

      return { admin, libraryId };
    };

    const emptied = await filled();

    await setFoldersQuietly(core, emptied.libraryId, []);
    await purge(emptied.libraryId, "tracks");
    expect(await countsOf(emptied.admin)).toEqual([]);

    // The last stage clears what the songs' purge left behind.
    const leftover = await filled();

    await purge(leftover.libraryId, "rest");
    expect(await countsOf(leftover.admin)).toEqual([]);
  });

  it("counts the albums an older release stored, beside a scan that changes them", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, root, lease } = await heldScan(stack, "Upgraded genres");

    await seedUncounted(stack, libraryId, root, [
      ...Array.from({ length: 250 }, (_, n) => ({ album: `Old ${n}`, genre: "Old genre" })),
      { album: "Gone", genre: "Gone" },
      { album: "No genre" },
    ]);

    // A scan changes three albums before the catch-up reaches them.
    await markMissing(stack, lease, [`${root}/old-250.flac`]);
    await upsert(stack, lease, [
      musicTrack(`${root}/old-0.flac`, 5000, 5, { album: "Old 0", genre: "Old genre" }),
      musicTrack(`${root}/new.flac`, 1000, 1, { album: "New", genre: "Old genre" }),
    ]);

    await caughtUp(stack, admin, [["Old genre", 251]]);

    // Running it again, and a scan of a counted album, move nothing.
    await catchUp(stack);
    await upsert(stack, lease, [
      musicTrack(`${root}/old-9.flac`, 5000, 5, { album: "Old 9", genre: "Old genre" }),
    ]);
    expect(await countsOf(admin)).toEqual([["Old genre", 251]]);
    expect((await albumPages(admin, "old genre", 100)).rows).toHaveLength(251);
    await finishScan(stack, lease);
  });

  it("files older albums only once their explicit songs are counted, so none shows early", async () => {
    if (stack === undefined) return;
    const { admin, libraryId, root, lease } = await heldScan(stack, "Older explicit genres");
    const kid = await explicitKid(stack, "genre-older-kid");

    await share(admin, libraryId, { kind: "user", userId: kid.userId }, "view");
    await seedUncounted(stack, libraryId, root, [
      { album: "All loud", genre: "Loud", explicit: true },
      { album: "Half loud", genre: "Half", explicit: true },
      { album: "Half loud", genre: "Half" },
    ]);

    await catchUp(stack);
    expect(await countsOf(kid)).toEqual([]);

    await runFunction(stack, internal.music.explicitTotals.catchUp, {}, Schema.Null);
    await caughtUp(stack, admin, [
      ["Half", 1],
      ["Loud", 1],
    ]);
    expect(await countsOf(kid)).toEqual([["Half", 1]]);
    await finishScan(stack, lease);
  });

  it("offers one mix on Home for a genre spelled two ways", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "genre-home");

    const shelf = await musicShelf(
      stack,
      [aiko],
      ["Tango", "TANGO"].flatMap((genre, index) =>
        Array.from({ length: 12 }, (_, n) => ({
          name: `${genre} ${n}`,
          explicit: false,
          album: `${genre} album ${n % 2}`,
          artist: `Artist ${index}${n % 2}`,
          genre,
          year: 1950 + 20 * index,
        })),
      ),
    );

    // The second spelling's albums are the hottest.
    await playedAgo(
      aiko,
      shelf.library.itemIds.flatMap((id, n) => playsOf(id, n < 12 ? 1 : 3)),
    );

    const { mixes } = await aiko.signedIn.client.query(api.music.library.personal, {});

    expect(
      mixes.filter((mix) => mix.kind === "genre").map(({ key, title }) => [key, title]),
    ).toEqual([["TANGO", "TANGO mix"]]);
    expect(await mixOf(aiko, "TANGO")).toEqual(new Set(shelf.library.itemIds));
  });

  it("keeps its calls inside Convex's limits over many libraries and genres", async () => {
    if (stack === undefined) return;
    const core = stack;
    const manager = await member(stack, "genre-wide");
    const wide = unique();

    await inOrder([0, 1, 2, 3, 4, 5], async (tens) =>
      seedLibraries(
        core,
        manager,
        Array.from({ length: 10 }, (_, ones) => ({
          name: `wide-genres-${wide}-${tens}${ones}`,
          kind: "music" as const,
          items: Array.from({ length: 30 }, (_song, n) =>
            songOn(
              `Wide ${tens}${ones} ${n}`,
              `Wide ${n % 10 === 0 ? "all" : `${tens}${ones} ${n}`}`,
              { explicit: n % 3 === 0 },
            ),
          ),
        })),
      ),
    );

    // With this many shelves, one read holds less than this library's genres.
    await seedLibraries(core, manager, [
      {
        name: `wide-genres-${wide}-long`,
        kind: "music",
        items: Array.from({ length: 99 }, (_song, n) => songOn(`Long ${n}`, `Long ${100 + n}`)),
      },
    ]);

    const mark = await logMark(stack);
    const names = await countsOf(manager);

    expect(new Set(names.map(([name]) => name)).size).toBe(names.length);
    expect(names).toHaveLength(60 * 27 + 1 + 99);

    const listed = async (range: { readonly endCursor?: string }) =>
      manager.signedIn.client.query(api.music.genres.list, {
        paginationOpts: { numItems: 100, cursor: null, ...range },
      });

    const first = await listed({});
    const pinned = await listed({ endCursor: first.continueCursor });

    expect(first.page.length).toBeLessThan(99);
    expect(pinned).toEqual({
      page: first.page,
      isDone: false,
      continueCursor: first.continueCursor,
    });
    expect((await albumPages(manager, "wide all", 100)).rows).toHaveLength(180);

    const usage = [
      ...(await usageSince(stack, mark, api.music.genres.list, 1)),
      ...(await usageSince(stack, mark, api.music.genres.albums, 1)),
    ];

    expect(
      usage.filter(
        (call) => !call.committed || call.reads >= READS_MAX || call.bytes >= READ_BYTES_MAX,
      ),
    ).toEqual([]);
  });
});
