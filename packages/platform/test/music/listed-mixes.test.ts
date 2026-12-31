import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { logMark, patchByHand, usageSince } from "../admin";
import { member } from "../devices";
import type { Member } from "../devices";
import { guestOf } from "../guests";
import { seedLibraries, share, unshare } from "../probe";
import type { Song } from "../probe";
import { refusal, signIn, unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { albumsByTitle, at, explicitKid, musicShelf, trackAt } from "./shelf";

const stack = coreStackFromEnvFile();

/** Ten days, each a day's sample of its own; few enough to open at once on a busy stack. */
const DAYS = Array.from({ length: 10 }, (_, n) => `2027-01-${String(n + 1).padStart(2, "0")}`);

/** `count` songs of an album of its own from `year`, all explicit or all clean. */
const albumOf = (
  title: string,
  year: number | undefined,
  {
    genre,
    explicit = false,
    count = 2,
  }: { genre?: string; explicit?: boolean; count?: number } = {},
): ReadonlyArray<Song> =>
  Array.from({ length: count }, (_, n) => {
    const song: Song = {
      name: `${title} ${n}`,
      explicit,
      album: title,
      artist: `Artist of ${title}`,
    };

    if (genre !== undefined) song.genre = genre;

    if (year !== undefined) song.year = year;

    return song;
  });

const decadesOf = (who: Member) => who.signedIn.client.query(api.music.library.decades, {});

const keysOf = async (who: Member): Promise<ReadonlyArray<string>> =>
  (await decadesOf(who)).map((mix) => mix.key);

const mixesOf = async (who: Member, title: string) => {
  const albumId = (await albumsByTitle(who)).get(title);

  if (albumId === undefined) throw new Error(`no album ${title}`);

  const { mixes } = await who.signedIn.client.query(api.music.albums.get, { albumId });

  if (mixes === undefined) throw new Error("the album answers no mixes");

  return mixes;
};

/** The fewest songs any of `mixes` opens with on any of `DAYS`, one mix after another. */
const fewest = async (
  who: Member,
  mixes: ReadonlyArray<{ readonly kind: "artist" | "genre" | "decade"; readonly key: string }>,
): Promise<number> => {
  const opened = await inOrder(mixes, async ({ kind, key }) =>
    Promise.all(
      DAYS.map(async (day) => who.signedIn.client.query(api.music.library.mix, { kind, key, day })),
    ),
  );

  return Math.min(...opened.flat().map((mix) => mix.trackIds.length));
};

/** Gives `trackIds` artwork named `hash`, as a scan that found a cover does. */
const withArt = (core: CoreStack, trackIds: ReadonlyArray<Id<"tracks">>, hash: string) =>
  patchByHand(core, "tracks", trackIds, { artHash: hash });

describe.skipIf(stack === undefined)("listed mixes", { timeout: 300_000 }, () => {
  it("lists sparse decades across libraries once each, newest first, each with songs every day", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    await musicShelf(
      stack,
      [aiko],
      [9999, 1995, 1991, 990, 95, 9, 0].flatMap((year) => albumOf(`One ${year}`, year)),
    );
    await musicShelf(
      stack,
      [aiko],
      [2024, 1990, 10_000, 12_345, -5, undefined].flatMap((year) =>
        albumOf(`Two ${String(year)}`, year),
      ),
    );

    const decades = await decadesOf(aiko);

    expect(decades.map(({ kind, key, title }) => [kind, key, title])).toEqual([
      ["decade", "9990", "9990s mix"],
      ["decade", "2020", "2020s mix"],
      ["decade", "1990", "90s mix"],
      ["decade", "0990", "990s mix"],
      ["decade", "0090", "0090s mix"],
      ["decade", "0000", "0s mix"],
    ]);
    expect(await fewest(aiko, decades)).toBe(2);
  });

  it("lists nothing for albums dated negative zero or between two decades, and no item", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    await musicShelf(stack, [aiko], [...albumOf("Minus", -0), ...albumOf("Between", 1999.5)]);

    expect(await decadesOf(aiko)).toEqual([]);
    expect(await mixesOf(aiko, "Minus")).toEqual([]);
    expect(await mixesOf(aiko, "Between")).toEqual([]);
  });

  it("names no mix to a session that may read music and not play it", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");

    await musicShelf(stack, [aiko], albumOf("Read", 1984, { genre: "Rock" }));

    const albumId = (await albumsByTitle(aiko)).get("Read");

    if (albumId === undefined) throw new Error("no album Read");

    const sessionOf = async (scopes: Array<"music:read" | "music:play">) => {
      const { key } = await aiko.signedIn.client.action(api.core.auth.apiKeys.create, {
        name: `mixes-${unique()}`,
        scopes,
      });

      return signIn(stack, "apiKey", { key });
    };

    const reader = await sessionOf(["music:read"]);
    const player = await sessionOf(["music:read", "music:play"]);
    const read = await reader.client.query(api.music.albums.get, { albumId });

    expect(read.album.trackCount).toBe(2);
    expect(read.mixes).toEqual([]);
    expect(await reader.client.query(api.music.library.decades, {})).toEqual([]);
    expect(
      (await player.client.query(api.music.albums.get, { albumId })).mixes?.map((mix) => mix.title),
    ).toEqual(["Rock mix", "80s mix"]);
  });

  it("reveals no decade, item, or artwork of songs the caller may not play", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const kid = await explicitKid(stack, "kid");
    const maker = await member(stack, "link-maker", "admin");

    const songs = [
      ...albumOf("Rude eighties", 1981, { genre: "Shared", explicit: true }),
      ...albumOf("Clean eighties", 1985, { genre: "Shared" }),
      ...albumOf("Rude seventies", 1975, { genre: "Rude", explicit: true }),
      ...albumOf("Gone sixties", 1965, { genre: "Gone" }),
    ];

    const shelf = await musicShelf(stack, [aiko, kid], songs, maker);

    await musicShelf(stack, [], albumOf("Private fifties", 1955, { genre: "Shared" }));
    await withArt(stack, [trackAt(shelf, 0), trackAt(shelf, 1)], "rudecover");
    await withArt(stack, [trackAt(shelf, 2), trackAt(shelf, 3)], "cleancover");

    const goneId = (await albumsByTitle(aiko)).get("Gone sixties");

    if (goneId === undefined) throw new Error("no album Gone sixties");

    // As a scan that no longer finds the album's songs leaves them.
    await patchByHand(stack, "tracks", [trackAt(shelf, 6), trackAt(shelf, 7)], { missing: true });
    await patchByHand(stack, "albums", [goneId], { trackCount: 0 });

    expect(await keysOf(aiko)).toEqual(["1980", "1970"]);
    expect(at(await decadesOf(aiko), 0).artUrl).toContain("rudecover");

    const kidDecades = await decadesOf(kid);

    expect(kidDecades.map((mix) => mix.key)).toEqual(["1980"]);
    expect(at(kidDecades, 0).artUrl).toContain("cleancover");

    const kidClean = await mixesOf(kid, "Clean eighties");

    expect(kidClean.map((mix) => mix.title)).toEqual(["Shared mix", "80s mix"]);
    expect(await fewest(kid, kidClean)).toBe(2);
    expect(await mixesOf(kid, "Rude eighties")).toEqual([]);
    expect(await mixesOf(kid, "Rude seventies")).toEqual([]);
    expect(await mixesOf(aiko, "Rude seventies")).toHaveLength(2);
    expect(
      (await aiko.signedIn.client.query(api.music.albums.get, { albumId: goneId })).mixes,
    ).toEqual([]);

    const albumId = (await albumsByTitle(kid)).get("Clean eighties");

    if (albumId === undefined) throw new Error("no album Clean eighties");

    const guest = await guestOf(stack, shelf.manager, {
      domain: "music",
      ref: { type: "album", id: albumId },
    });

    expect(await refusal(guest.signedIn.client.query(api.music.library.decades, {}))).toBe(
      "forbidden",
    );
    expect(await refusal(guest.signedIn.client.query(api.music.albums.get, { albumId }))).toBe(
      "forbidden",
    );

    await unshare(shelf.manager, shelf.library.libraryId, { kind: "user", userId: aiko.userId });

    expect(await decadesOf(aiko)).toEqual([]);
    expect(await refusal(aiko.signedIn.client.query(api.music.albums.get, { albumId }))).toBe(
      "not_found",
    );
  });

  it("names an album's mixes by its own tags, and none it does not have", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const longest = "g".repeat(96);

    await musicShelf(
      stack,
      [aiko],
      [
        ...albumOf("Both", 1994, { genre: "Rock" }),
        ...albumOf("Lower", undefined, { genre: "rock" }),
        ...albumOf("Untagged", undefined),
        ...albumOf("Blank", 10_000, { genre: "   " }),
        ...albumOf("Longest", -1, { genre: longest }),
        ...albumOf("Over", undefined, { genre: `${longest}h` }),
      ],
    );

    const named = await Promise.all(
      ["Both", "Lower", "Untagged", "Blank", "Longest", "Over"].map(async (title) =>
        (await mixesOf(aiko, title)).map((mix) => [mix.kind, mix.key, mix.title]),
      ),
    );

    const long = [["genre", longest, `${longest} mix`]];

    expect(named).toEqual([
      [
        ["genre", "Rock", "Rock mix"],
        ["decade", "1990", "90s mix"],
      ],
      [["genre", "rock", "rock mix"]],
      [],
      [],
      long,
      long,
    ]);
    // Tags that differ only in case are two genres, each of its own songs.
    expect(await fewest(aiko, [{ kind: "genre", key: "rock" }])).toBe(2);
  });

  it("reads a bounded part of a library however many albums and decades it holds", async () => {
    if (stack === undefined) return;
    const aiko = await member(stack, "aiko");
    const manager = await member(stack, "decades-manager");

    // 400 albums of one decade, 45 more decades of one album each, and 60 libraries of one album.
    const libraries = await seedLibraries(stack, manager, [
      ...Array.from({ length: 4 }, (_, part) => ({
        name: `wide-${unique()}`,
        kind: "music" as const,
        items: Array.from({ length: 100 }, (_song, n) =>
          albumOf(`Wide ${part} ${n}`, 2000 + (n % 10), { count: 1 }),
        ).flat(),
      })),
      {
        name: `sparse-${unique()}`,
        kind: "music" as const,
        items: Array.from({ length: 45 }, (_, n) =>
          albumOf(`Sparse ${n}`, 1990 - 40 * n, { count: 1 }),
        ).flat(),
      },
      ...Array.from({ length: 60 }, (_, n) => ({
        name: `small-${unique()}`,
        kind: "music" as const,
        items: [...albumOf(`Small ${n}`, 2010, { count: 1 })],
      })),
    ]);

    await Promise.all(
      libraries
        .slice(0, 5)
        .map(async ({ libraryId }) =>
          share(manager, libraryId, { kind: "user", userId: aiko.userId }, "view"),
        ),
    );

    const mark = await logMark(stack);

    expect(await keysOf(aiko)).toEqual([
      "2000",
      ...Array.from({ length: 39 }, (_, n) => String(1990 - 40 * n).padStart(4, "0")),
    ]);

    const [few] = await usageSince(stack, mark, api.music.library.decades, 1);

    expect(few?.reads).toBeLessThan(1000);

    const shareMore = (from: number, to: number) =>
      Promise.all(
        libraries
          .slice(from, to)
          .map(async ({ libraryId }) =>
            share(manager, libraryId, { kind: "user", userId: aiko.userId }, "view"),
          ),
      );

    // As many libraries as the read looks in, so it finds every one's decades.
    await shareMore(5, 48);

    const crowdedMark = await logMark(stack);
    const crowded = await decadesOf(aiko);

    expect(crowded.slice(0, 3).map((mix) => mix.key)).toEqual(["2010", "2000", "1990"]);
    expect(await fewest(aiko, crowded.slice(0, 3))).toBeGreaterThan(0);

    const [many] = await usageSince(stack, crowdedMark, api.music.library.decades, 1);

    expect(many?.reads).toBeLessThan(5000);
    expect(many?.committed).toBe(true);

    // Past that many it looks in the first by id, most of them small ones here.
    await shareMore(48, libraries.length);

    expect(at(await decadesOf(aiko), 0).key).toBe("2010");
  });
});
