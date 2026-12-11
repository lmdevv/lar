import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import { inOrder } from "../../convex/core/lib/inOrder";
import { addRanks, playRank, rankOf } from "../../convex/music/heat";
import { seededRandom } from "../../convex/music/picking";
import { logMark, patchByHand, usageSince } from "../admin";
import type { CallUsage } from "../admin";
import { eventually } from "../core/jobs/driver";
import { member } from "../devices";
import type { Member } from "../devices";
import { seedLibrary, share } from "../probe";
import type { Song } from "../probe";
import { unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { albumsByTitle, at, musicShelf, onAlbum, trackAt } from "./shelf";
import {
  OFFLINE_PLAYS_MAX,
  catalogOf,
  catchUpPage,
  catchUpsScheduledSince,
  dayOf,
  days,
  listeningOf,
  offline,
  playedAgo,
  playsOf,
  statsLeft,
  storeUncounted,
} from "./stats";
import type { Ago, StatsRow } from "./stats";

const stack = coreStackFromEnvFile();

/** Convex's per-call limits (ADR 0013). */
const READS_MAX = 32_000;

const READ_BYTES_MAX = 16 * 1024 * 1024;

const WRITES_MAX = 16_000;

const withinLimits = (usage: ReadonlyArray<CallUsage>): boolean =>
  usage.length > 0 &&
  usage.every(
    (call) =>
      call.committed &&
      call.reads < READS_MAX &&
      call.bytes < READ_BYTES_MAX &&
      call.writes < WRITES_MAX,
  );

const countOf = (rows: ReadonlyArray<StatsRow>, id: string): number | undefined =>
  rows.find((row) => row.id === id)?.count;

const sum = (rows: ReadonlyArray<StatsRow>): number =>
  rows.reduce((total, row) => total + row.count, 0);

/** Every person's plays counted, waiting for the catch-up the calls scheduled. */
const allCounted = async (core: CoreStack, who: Member) =>
  eventually(
    "every play to be counted",
    async () => {
      const stats = await listeningOf(core, who.userId);

      return stats.uncounted === 0 ? stats : null;
    },
    60_000,
  );

describe.skipIf(stack === undefined)("music listening stats", { timeout: 300_000 }, () => {
  it("adds a play to its song, its album, and each artist it credits, once however often it is sent", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const shelf = await musicShelf(
      stack,
      [aiko],
      [
        onAlbum("Stats One", "Alone"),
        { name: "Duet", explicit: false, album: "Stats Duet", artists: ["Seed Artist", "Guest"] },
        onAlbum("Stats Two", "Elsewhere"),
      ],
    );

    const [alone, duet, elsewhere] = [0, 1, 2].map((n) => trackAt(shelf, n));

    if (alone === undefined || duet === undefined || elsewhere === undefined) {
      throw new Error("no songs");
    }

    const sentAt = Date.now();
    const plays = offline([...playsOf(alone, 2, days(1)), ...playsOf(duet, 1, days(2))], sentAt);

    expect(
      await aiko.signedIn.client.mutation(api.music.play.reportOffline, { plays, sentAt }),
    ).toEqual({ recorded: 3 });
    expect(
      await aiko.signedIn.client.mutation(api.music.play.reportOffline, { plays, sentAt }),
    ).toEqual({ recorded: 0 });

    const started = await aiko.signedIn.client.mutation(api.music.play.start, {
      trackId: elsewhere,
    });

    const reported = { trackId: elsewhere, playbackId: started.playbackId };

    expect(await aiko.signedIn.client.mutation(api.music.play.report, reported)).toEqual({
      recorded: true,
    });
    expect(await aiko.signedIn.client.mutation(api.music.play.report, reported)).toEqual({
      recorded: false,
    });

    const stats = await listeningOf(stack, aiko.userId);
    const { albumIds } = await catalogOf(stack, shelf.library.libraryId);

    expect(stats.plays).toBe(4);
    expect(stats.uncounted).toBe(0);
    expect(new Map(stats.tracks.map((row) => [row.id, row.count]))).toEqual(
      new Map([
        [alone, 2],
        [duet, 1],
        [elsewhere, 1],
      ]),
    );
    expect(stats.albums.map((row) => row.count).toSorted((left, right) => left - right)).toEqual([
      1, 1, 2,
    ]);
    expect(stats.albums.every((row) => albumIds.includes(row.id))).toBe(true);
    // Seed Artist: every play; Guest: the duet's.
    expect(stats.artists.map((row) => row.count).toSorted((left, right) => left - right)).toEqual([
      1, 4,
    ]);

    const aloneRow = stats.tracks.find((row) => row.id === alone);

    if (aloneRow === undefined) throw new Error("no row for the song played twice");

    expect(aloneRow.rank).toBeCloseTo(
      addRanks(playRank(aloneRow.lastPlayedAt), playRank(aloneRow.lastPlayedAt - 60_000)),
      9,
    );
  });

  it("keeps the same stats whatever order and calls the plays arrive in", async () => {
    if (stack === undefined) return;
    const [aiko, ben] = await Promise.all([member(stack, "aiko"), member(stack, "ben")]);

    const shelf = await musicShelf(
      stack,
      [aiko, ben],
      Array.from({ length: 12 }, (_, n) => onAlbum(`Order ${n % 4}`, `Ordered ${n}`)),
    );

    const random = seededRandom("order");

    const plays: ReadonlyArray<Ago> = Array.from({ length: 120 }, (_, n) => ({
      trackId: trackAt(shelf, Math.floor(random() * 12)),
      agoMs: Math.floor(random() * days(400)) + n,
    }));

    const reordered = plays
      .map((play) => ({ play, key: random() }))
      .toSorted((left, right) => left.key - right.key)
      .map(({ play }) => play);

    expect(await playedAgo(aiko, plays)).toBe(120);
    expect(
      (
        await inOrder([0, 1, 2, 3], async (n) =>
          playedAgo(ben, reordered.slice(n * 30, (n + 1) * 30)),
        )
      ).reduce((total, count) => total + count, 0),
    ).toBe(120);

    const [ofAiko, ofBen] = await Promise.all([
      listeningOf(stack, aiko.userId),
      listeningOf(stack, ben.userId),
    ]);

    for (const table of ["tracks", "albums", "artists"] as const) {
      const theirs = new Map(ofBen[table].map((row) => [row.id, row]));

      expect(ofBen[table]).toHaveLength(ofAiko[table].length);

      for (const row of ofAiko[table]) {
        const other = theirs.get(row.id);

        expect(other?.count).toBe(row.count);
        // Each call lands its plays a few milliseconds apart by the server's clock.
        expect(Math.abs((other?.lastPlayedAt ?? 0) - row.lastPlayedAt)).toBeLessThan(10_000);
        expect(other?.rank ?? 0).toBeCloseTo(row.rank, 5);
      }
    }
  });

  it("adds plays stored before the stats exactly once through the catch-up, while new plays arrive", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const shelf = await musicShelf(
      stack,
      [aiko],
      Array.from({ length: 6 }, (_, n) => onAlbum(`Before ${n % 2}`, `Old ${n}`)),
    );

    const now = Date.now();

    // Songs 0 to 2 only have uncounted plays; 3 to 5 also get new ones.
    const old = Array.from({ length: 330 }, (_, n) => ({
      trackId: trackAt(shelf, n % 6),
      playedAt: now - days(1 + (n % 300)) - n,
    }));

    await storeUncounted(stack, aiko.userId, old);

    const stored = await listeningOf(stack, aiko.userId);

    expect(stored.uncounted).toBe(330);
    expect(stored.tracks).toHaveLength(0);

    const fresh = [3, 4, 5].flatMap((n) => playsOf(trackAt(shelf, n), 20, days(n)));
    const started = Date.now();

    // One page takes 200 of the 330; only the pages it schedules can count the rest.
    await Promise.all([catchUpPage(stack), playedAgo(aiko, fresh)]);

    const counted = await allCounted(stack, aiko);

    expect(catchUpsScheduledSince(started)).toBeGreaterThan(0);

    expect(counted.plays).toBe(390);
    expect(sum(counted.tracks)).toBe(390);
    expect(sum(counted.albums)).toBe(390);
    expect(sum(counted.artists)).toBe(390);

    for (const n of [0, 1, 2]) {
      const times = old.filter((play) => play.trackId === trackAt(shelf, n));
      const row = counted.tracks.find((one) => one.id === trackAt(shelf, n));
      const [first, ...rest] = times.map((play) => play.playedAt);

      if (first === undefined || row === undefined) throw new Error(`no plays of song ${n}`);

      expect(row.count).toBe(55);
      expect(row.lastPlayedAt).toBe(Math.max(first, ...rest));
      expect(row.rank).toBeCloseTo(rankOf([first, ...rest]), 9);
    }

    for (const n of [3, 4, 5]) expect(countOf(counted.tracks, trackAt(shelf, n))).toBe(75);

    // Another page finds nothing of theirs to add.
    await catchUpPage(stack);

    expect(await listeningOf(stack, aiko.userId)).toEqual(counted);
  });

  it("adds a play the catch-up finds to the album it was played on, though its song moved since", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const shelf = await musicShelf(
      stack,
      [aiko],
      [onAlbum("Filed", "Refiled"), onAlbum("Moved to", "Stays")],
    );

    const song = trackAt(shelf, 0);
    const albums = await albumsByTitle(aiko);
    const [filed, moved] = [albums.get("Filed"), albums.get("Moved to")];

    if (filed === undefined || moved === undefined) throw new Error("no albums");

    const now = Date.now();

    await storeUncounted(stack, aiko.userId, [
      { trackId: song, playedAt: now - days(2) },
      { trackId: song, playedAt: now - days(1) },
    ]);
    await patchByHand(stack, "tracks", [song], { albumId: moved });
    await catchUpPage(stack);

    const stats = await allCounted(stack, aiko);

    expect(countOf(stats.tracks, song)).toBe(2);
    expect(countOf(stats.albums, filed)).toBe(2);
    expect(countOf(stats.albums, moved)).toBeUndefined();
  });

  it("counts a 500-play offline report within a call's limits, and a resend adds nothing", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    const shelf = await musicShelf(
      stack,
      [aiko],
      Array.from({ length: 250 }, (_, n) => onAlbum(`Bulk ${n % 25}`, `Bulk ${n}`)),
    );

    const plays = Array.from({ length: OFFLINE_PLAYS_MAX }, (_, n) => ({
      trackId: trackAt(shelf, n % 250),
      agoMs: days(n % 90) + n,
    }));

    const sentAt = Date.now();
    const mark = await logMark(stack);
    const sent = { plays: offline(plays, sentAt), sentAt };

    expect(await aiko.signedIn.client.mutation(api.music.play.reportOffline, sent)).toEqual({
      recorded: OFFLINE_PLAYS_MAX,
    });

    const inline = await listeningOf(stack, aiko.userId);

    expect(inline.uncounted).toBe(0);
    expect(withinLimits(await usageSince(stack, mark, api.music.play.reportOffline, 1))).toBe(true);
    expect(await aiko.signedIn.client.mutation(api.music.play.reportOffline, sent)).toEqual({
      recorded: 0,
    });

    const stats = await allCounted(stack, aiko);

    expect(stats.tracks).toHaveLength(250);
    expect(stats.tracks.every((row) => row.count === 2)).toBe(true);
    expect(stats.albums.every((row) => row.count === 20)).toBe(true);
    expect(sum(stats.artists)).toBe(OFFLINE_PLAYS_MAX);
  });

  it("deletes a removed library's stats rows, every person's, and keeps another library's", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "stats-admin", "admin");
    const [aiko, ben] = await Promise.all([member(stack, "aiko"), member(stack, "ben")]);

    const shelf = await musicShelf(
      stack,
      [aiko, ben],
      [
        onAlbum("Removed", "Gone 1"),
        {
          name: "Gone 2",
          explicit: false,
          album: "Removed Duet",
          artists: ["Seed Artist", "Featured"],
        },
        onAlbum("Removed Too", "Gone 3"),
      ],
      admin,
    );

    const kept = await musicShelf(stack, [aiko], [onAlbum("Kept", "Stays")]);
    const catalog = await catalogOf(stack, shelf.library.libraryId);
    const ids = { trackIds: shelf.library.itemIds, ...catalog };

    await playedAgo(
      aiko,
      [...shelf.library.itemIds, ...kept.library.itemIds].flatMap((id) => playsOf(id, 2)),
    );
    await playedAgo(
      ben,
      shelf.library.itemIds.flatMap((id) => playsOf(id, 1)),
    );

    // 3 songs, 3 albums, and 2 artists for each of the two people.
    expect(await statsLeft(stack, ids)).toBe(16);

    await admin.signedIn.client.mutation(api.core.libraries.remove, {
      libraryId: shelf.library.libraryId,
    });

    await eventually(
      "the purge to delete the removed library's stats",
      async () => ((await statsLeft(stack, ids)) === 0 ? true : null),
      90_000,
    );

    const left = await listeningOf(stack, aiko.userId);

    expect(left.tracks.map((row) => row.id)).toEqual([trackAt(kept, 0)]);
    expect(left.albums).toHaveLength(1);
    expect(left.artists).toHaveLength(1);
  });

  it("keeps 5,000 plays across 1,500 songs, and answers Home's shelves and mixes within a call's limits", async () => {
    if (stack === undefined) return;

    const [manager, aiko] = await Promise.all([
      member(stack, "bulk-manager"),
      member(stack, "aiko"),
    ]);

    const GENRES = ["Rock", "Jazz", "Pop", "Folk", "Soul", "Metal"];
    const prefix = `bulk ${unique()}`;

    // 10 libraries of 150 songs: 10 albums of 15 each, one artist to every 2 albums.
    const songsOf = (library: number): ReadonlyArray<Song> =>
      Array.from({ length: 150 }, (_, n) => {
        const album = library * 10 + Math.floor(n / 15);

        return {
          name: `${prefix} ${library} ${n}`,
          explicit: false,
          album: `${prefix} album ${album}`,
          artist: `${prefix} artist ${Math.floor(album / 2) % 40}`,
          genre: at(GENRES, album % GENRES.length),
          year: 1960 + (album % 60),
        };
      });

    const libraries = await inOrder(
      Array.from({ length: 10 }, (_, n) => n),
      async (n) =>
        seedLibrary(stack, manager, {
          name: `${prefix} ${n}`,
          kind: "music",
          items: [...songsOf(n)],
        }),
    );

    await Promise.all(
      libraries.map(async (library) =>
        share(manager, library.libraryId, { kind: "user", userId: aiko.userId }, "view"),
      ),
    );

    const songs = libraries.flatMap((library) => library.itemIds);

    expect(songs).toHaveLength(1500);

    // Every song once, and the first 350 ten more times, at random over the last year.
    const random = seededRandom("bulk");

    const plays: ReadonlyArray<Ago> = [
      ...songs.map((trackId) => ({ trackId, agoMs: Math.floor(random() * days(365)) })),
      ...songs.slice(0, 350).flatMap((trackId) =>
        Array.from({ length: 10 }, (_, k) => ({
          trackId,
          agoMs: Math.floor(random() * days(365)) + k + 1,
        })),
      ),
    ];

    expect(plays).toHaveLength(5000);

    const mark = await logMark(stack);

    expect(await playedAgo(aiko, plays)).toBe(5000);

    const stats = await allCounted(stack, aiko);

    expect(stats.plays).toBe(5000);
    expect(stats.tracks).toHaveLength(1500);
    expect(sum(stats.tracks)).toBe(5000);
    expect(sum(stats.albums)).toBe(5000);
    expect(sum(stats.artists)).toBe(5000);

    const shelves = await aiko.signedIn.client.query(api.music.library.personal, {});

    expect(shelves.quickPicks).toHaveLength(8);
    expect(shelves.topArtists).toHaveLength(12);
    expect(shelves.forgotten.length).toBeGreaterThan(0);
    expect(shelves.mixes.length).toBeGreaterThan(0);

    const artistId = at(shelves.topArtists, 0).id;

    const mixes = await Promise.all([
      aiko.signedIn.client.query(api.music.library.mix, {
        kind: "artist",
        key: artistId,
        day: dayOf(),
      }),
      aiko.signedIn.client.query(api.music.library.mix, {
        kind: "genre",
        key: "Rock",
        day: dayOf(),
      }),
      aiko.signedIn.client.query(api.music.library.mix, {
        kind: "decade",
        key: "1990",
        day: dayOf(),
      }),
    ]);

    expect(mixes.map((mix) => mix.trackIds.length)).toEqual([50, 50, 50]);

    const usage = await Promise.all([
      usageSince(stack, mark, api.music.play.reportOffline, 10),
      usageSince(stack, mark, api.music.library.personal, 1),
      usageSince(stack, mark, api.music.library.mix, 3),
    ]);

    expect(usage.map((calls) => withinLimits(calls))).toEqual([true, true, true]);
  });
});
