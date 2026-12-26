import { join } from "node:path";

import { Effect, HashSet, Ref } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ScanActivity } from "../library/scan-activity.ts";
import { artPath } from "./art-store.ts";
import { TAGS_READER_VERSION } from "./tag-reader.ts";
import {
  describeScan,
  LibraryEmpty,
  LibraryUnavailable,
  scanLibrary,
  storedFingerprint,
  type ScanProgress,
} from "./music-scan.ts";
import { setFlacComments } from "./testing/flac-comments.ts";
import {
  coreFingerprint,
  makeDirectory,
  LAR_TEST_TIMEOUT,
  linkTo,
  memoryCatalog,
  type MemoryCatalog,
  moveFile,
  PNG,
  removeDirectory,
  replaceInPlace,
  setFileTime,
  setMode,
  sizeOf,
  writeBytes,
  writeSong,
} from "./testing/music-fixtures.ts";

let work = "";

beforeEach(async () => {
  work = await makeDirectory("scan");
});

afterEach(async () => {
  await removeDirectory(work);
});

const scanOnce = (
  memory: MemoryCatalog,
  folders: ReadonlyArray<string>,
  mode: "incremental" | "full" = "incremental",
) =>
  Effect.gen(function* () {
    const progress = yield* Ref.make<ScanProgress>({ done: 0, total: null, message: "" });
    const released = yield* Ref.make(HashSet.empty<string>());

    return yield* scanLibrary(
      {
        libraryId: "library",
        folders,
        dataDir: join(work, "data"),
        photosDir: join(work, "photos"),
        mode,
      },
      memory.catalog,
      progress,
      released,
    );
  });

/** A library of one artist folder with two songs, one crediting a guest, and both sidecars. */
const writeArtistFolder = async (root: string) => {
  const tags = { artist: "Sintel Band", album: "First", album_artist: "Sintel Band" };

  await writeSong(join(root, "Sintel Band", "First", "01 Opening.flac"), {
    seconds: 1,
    tags: { ...tags, title: "Opening" },
  });
  await writeSong(join(root, "Sintel Band", "First", "02 Guest.flac"), {
    seconds: 1,
    tags: { ...tags, title: "Guest", artist: "Visiting Singer" },
  });
  await writeBytes(join(root, "Sintel Band", "artist.png"), PNG);
  await writeBytes(join(root, "Sintel Band", "banner.png"), PNG);
};

describe("storedFingerprint", () => {
  it("keeps what the core keeps: short text as it is, long text bounded with its hash", () => {
    const short = "Artist/Album/cover.jpg:1:2";
    const long = `${"a".repeat(958)}\u{1F3B5}${"b".repeat(400)}`;

    expect(storedFingerprint(short)).toBe(short);
    expect(storedFingerprint(long)).toBe(coreFingerprint(long));
    expect(storedFingerprint(long)).toHaveLength(1023);
    expect(storedFingerprint(`${long}c`)).not.toBe(storedFingerprint(long));
  });
});

describe("scanLibrary", { timeout: LAR_TEST_TIMEOUT }, () => {
  it("signals walk activity for directory listings and file stats before indexing", async () => {
    await writeBytes(join(work, "Album", "cover.png"), PNG);
    const memory = await Effect.runPromise(memoryCatalog);
    let reads = 0;

    await Effect.runPromise(
      scanOnce(memory, [work]).pipe(
        Effect.provideService(ScanActivity, () => {
          reads += 1;
        }),
      ),
    );

    // The root stat and real path, both directory listings, and the artwork stat.
    expect(reads).toBeGreaterThanOrEqual(5);
  });

  it("writes each song with its tags, art, lyrics, and explicit flag, and nothing on a rescan", async () => {
    const root = join(work, "music");

    // A folder deep enough that its artwork's fingerprint passes the core's 1,024 characters.
    const deep = join(
      root,
      ...Array.from({ length: 6 }, (_, level) => `${"Deep".repeat(48)}${level}`),
    );

    await writeSong(join(root, "Sintel Band", "First", "01 Opening.flac"), {
      seconds: 1,
      tags: {
        title: "Opening",
        artist: "Sintel Band",
        album: "First",
        track: "1",
        date: "2010",
        genre: "Score",
        ITUNESADVISORY: "1",
      },
    });
    await writeBytes(join(root, "Sintel Band", "First", "cover.png"), PNG);
    await writeBytes(join(root, "Sintel Band", "First", "01 Opening.lrc"), "[00:00.50]Hello\n");
    await writeSong(join(root, "Loose Track.mp3"), { seconds: 1 });
    await writeSong(join(deep, "Deep Song.flac"), { seconds: 1, tags: { title: "Deep" } });
    await writeBytes(join(deep, "folder.png"), PNG);

    const memory = await Effect.runPromise(memoryCatalog);
    const summary = await Effect.runPromise(scanOnce(memory, [root]));

    expect(summary).toEqual({ files: 3, updated: 3, moved: 0, missing: 0, failed: 0 });
    expect(describeScan(summary)).toBe("3 files, 3 updated, 0 missing");

    const tracks = await Effect.runPromise(memory.tracks);
    const opening = tracks.get(join(root, "Sintel Band", "First", "01 Opening.flac"));
    const loose = tracks.get(join(root, "Loose Track.mp3"))?.track;
    const deepSong = tracks.get(join(deep, "Deep Song.flac"))?.track;

    expect(opening?.track).toMatchObject({
      title: "Opening",
      artist: "Sintel Band",
      album: "First",
      trackNumber: 1,
      year: 2010,
      genre: "Score",
      codec: "flac",
      lossless: true,
      explicit: true,
    });
    expect(opening?.track.folderArt).toMatch(/^Sintel Band\/First\/cover\.png:/u);
    expect(opening?.lyrics.lyricsFiles).toMatch(/^01 Opening\.lrc:/u);
    expect(opening?.lyrics.lyrics).toHaveLength(1);
    expect(opening?.track.artHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(await sizeOf(artPath(join(work, "data"), opening?.track.artHash ?? ""))).toBe(
      PNG.length,
    );
    expect(loose).toMatchObject({
      title: "Loose Track",
      artist: "Unknown Artist",
      album: "Unknown Album",
      codec: "mp3",
      explicit: false,
    });
    expect(loose === undefined ? [] : Object.keys(loose)).not.toContain("albumArtist");
    expect(loose === undefined ? [] : Object.keys(loose)).not.toContain("artHash");
    expect(deepSong?.folderArt?.length).toBeGreaterThan(1024);

    await Effect.runPromise(memory.writes);

    const again = await Effect.runPromise(scanOnce(memory, [root]));

    expect(again).toEqual({ files: 3, updated: 0, moved: 0, missing: 0, failed: 0 });
    expect(await Effect.runPromise(memory.writes)).toEqual({
      upserted: [],
      moved: [],
      missing: [],
      lyrics: [],
      sidecars: [],
    });
  });

  it("follows a moved song, marks a deleted one missing, and reads only lyrics when a lyric file changes", async () => {
    const root = join(work, "music");
    const first = join(root, "Album", "01 One.flac");
    const second = join(root, "Album", "02 Two.flac");

    await writeSong(first, { seconds: 1, tags: { title: "One", album: "Album" } });
    await writeSong(second, { seconds: 2, tags: { title: "Two", album: "Album" } });

    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));
    await Effect.runPromise(memory.writes);

    const moved = join(root, "Renamed", "One Again.flac");

    await writeBytes(join(root, "Renamed", ".keep"), "");
    await moveFile(first, moved);
    await removeDirectory(second);
    await writeBytes(join(root, "Album", "01 One.txt"), "Words");

    const summary = await Effect.runPromise(scanOnce(memory, [root]));
    const writes = await Effect.runPromise(memory.writes);

    expect(summary).toEqual({ files: 1, updated: 0, moved: 1, missing: 1, failed: 0 });
    expect(writes.moved.map((move) => [move.from, move.track.path])).toEqual([[first, moved]]);
    expect(writes.missing).toEqual([second]);

    await writeBytes(join(root, "Renamed", "One Again.txt"), "Words");
    await setFileTime(join(root, "Renamed", "One Again.txt"), 1_700_000_000_000);

    const lyricsOnly = await Effect.runPromise(scanOnce(memory, [root]));

    expect(lyricsOnly.updated).toBe(1);
    expect(await Effect.runPromise(memory.writes)).toMatchObject({ upserted: [], lyrics: [moved] });
  });

  it("reads every file again on a full scan, so a tag edited in place is picked up", async () => {
    const song = join(work, "music", "Album", "01 Song.flac");

    await writeSong(song, { seconds: 1, tags: { title: "Before", album: "Album" } });
    await setFileTime(song, 1_700_000_000_000);

    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [join(work, "music")]));
    await Effect.runPromise(memory.writes);

    // The same number of bytes and the same modification time: only the tag's text differs.
    await replaceInPlace(song, "title=Before", "title=Edited");
    await setFileTime(song, 1_700_000_000_000);

    const incremental = await Effect.runPromise(scanOnce(memory, [join(work, "music")]));

    expect(incremental.updated).toBe(0);
    expect((await Effect.runPromise(memory.writes)).upserted).toEqual([]);

    const full = await Effect.runPromise(scanOnce(memory, [join(work, "music")], "full"));
    const writes = await Effect.runPromise(memory.writes);

    expect(full).toEqual({ files: 1, updated: 1, moved: 0, missing: 0, failed: 0 });
    expect(writes.upserted).toEqual([song]);
    expect((await Effect.runPromise(memory.tracks)).get(song)?.track.title).toBe("Edited");
  });

  it("sends separate artist values, and reads every file again that an older tag reader read", async () => {
    const root = join(work, "music");
    const together = join(root, "Album", "01 Together.flac");
    const alone = join(root, "Album", "02 Alone.flac");

    await writeSong(together, { seconds: 1 });
    await setFlacComments(together, [
      ["TITLE", "Together"],
      ["ALBUM", "Album"],
      ["ARTIST", "Mora"],
      ["ARTIST", "JHAYCO"],
      ["ALBUMARTIST", "Mora"],
      ["ALBUMARTIST", "JHAYCO"],
    ]);
    await writeSong(alone, { seconds: 1, tags: { title: "Alone", artist: "Mora & JHAYCO" } });

    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));

    const tracks = await Effect.runPromise(memory.tracks);

    expect(tracks.get(together)?.track).toMatchObject({
      artist: "Mora & JHAYCO",
      artists: ["Mora", "JHAYCO"],
      albumArtist: "Mora & JHAYCO",
      albumArtists: ["Mora", "JHAYCO"],
      tagsReader: TAGS_READER_VERSION,
    });
    expect(tracks.get(alone)?.track).toMatchObject({
      artist: "Mora & JHAYCO",
      tagsReader: TAGS_READER_VERSION,
    });
    expect(Object.keys(tracks.get(alone)?.track ?? {})).not.toContain("artists");

    await Effect.runPromise(memory.writes);
    expect((await Effect.runPromise(scanOnce(memory, [root]))).updated).toBe(0);

    // The core answers what a release before the tag reader stored: tag reader 0.
    await Effect.runPromise(memory.olderReader);

    const again = await Effect.runPromise(scanOnce(memory, [root]));

    expect(again).toEqual({ files: 2, updated: 2, moved: 0, missing: 0, failed: 0 });
    expect((await Effect.runPromise(memory.writes)).upserted.toSorted()).toEqual([together, alone]);
  });

  it("stops without marking anything missing when a folder the core knows songs in is empty", async () => {
    const root = join(work, "music");
    const other = join(work, "other");

    await writeSong(join(root, "Song.flac"), { seconds: 1 });
    await writeSong(join(other, "Kept.flac"), { seconds: 1 });

    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root, other]));
    await removeDirectory(join(root, "Song.flac"));

    const failed = await Effect.runPromise(Effect.flip(scanOnce(memory, [root, other])));

    expect(failed).toBeInstanceOf(LibraryEmpty);
    expect(failed.message).toContain(root);
    expect((await Effect.runPromise(memory.writes)).missing).toEqual([]);

    const unreadable = await Effect.runPromise(
      Effect.flip(scanOnce(memory, [join(work, "nowhere")])),
    );

    expect(unreadable).toBeInstanceOf(LibraryUnavailable);
  });

  it("syncs unambiguous local artist sidecars, skips unchanged ones, and clears removed ones", async () => {
    const root = join(work, "music");

    await writeSong(join(root, "Sintel Band", "First", "01 Opening.flac"), {
      seconds: 1,
      tags: { title: "Opening", artist: "Sintel Band", album: "First" },
    });
    await writeBytes(join(root, "Sintel Band", "artist.png"), PNG);
    await writeBytes(join(root, "Sintel Band", "banner.png"), PNG);
    // Root and album-level sidecars must be ignored.
    await writeBytes(join(root, "artist.png"), PNG);
    await writeBytes(join(root, "Sintel Band", "First", "artist.png"), PNG);

    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));

    const firstWrites = await Effect.runPromise(memory.writes);
    const stored = await Effect.runPromise(memory.sidecars);

    expect(firstWrites.sidecars).toHaveLength(1);
    expect(firstWrites.sidecars[0]?.artistKey).toBe("sintel band");
    expect(firstWrites.sidecars[0]?.portrait?.key).toMatch(/^Sintel Band\/artist\.png:/u);
    expect(firstWrites.sidecars[0]?.cover?.key).toMatch(/^Sintel Band\/banner\.png:/u);
    expect(stored.get("sintel band")?.portrait?.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(stored.get("sintel band")?.cover?.hash).toMatch(/^[0-9a-f]{64}$/u);

    // Unchanged rescan emits zero sidecar updates.
    await Effect.runPromise(scanOnce(memory, [root]));
    expect((await Effect.runPromise(memory.writes)).sidecars).toEqual([]);

    // Removing banner.png clears only cover while keeping portrait intact.
    await removeDirectory(join(root, "Sintel Band", "banner.png"));
    await Effect.runPromise(scanOnce(memory, [root]));

    const afterRemove = await Effect.runPromise(memory.writes);
    const remaining = await Effect.runPromise(memory.sidecars);

    expect(afterRemove.sidecars).toHaveLength(1);
    expect(afterRemove.sidecars[0]?.artistKey).toBe("sintel band");
    expect(afterRemove.sidecars[0]?.portrait?.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(afterRemove.sidecars[0]?.cover).toBeNull();
    expect(remaining.get("sintel band")?.portrait).toBeDefined();
    expect(remaining.get("sintel band")?.cover).toBeUndefined();
  });

  it("keeps an artist's sidecars on a rescan when one song credits a guest", async () => {
    const root = join(work, "music");

    await writeArtistFolder(root);
    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));
    expect((await Effect.runPromise(memory.writes)).sidecars).toHaveLength(1);
    const stored = await Effect.runPromise(memory.sidecars);

    await Effect.runPromise(scanOnce(memory, [root]));
    expect((await Effect.runPromise(memory.writes)).sidecars).toEqual([]);
    expect(await Effect.runPromise(memory.sidecars)).toEqual(stored);
  });

  it("gives a folder of joint songs the same artist on a first, a repeated, and a full scan", async () => {
    const root = join(work, "music");
    const song = join(root, "Mora", "Joint", "01 Together.flac");

    await writeSong(song, { seconds: 1 });
    await setFlacComments(song, [
      ["TITLE", "Together"],
      ["ALBUM", "Joint"],
      ["ARTIST", "Mora & JHAYCO"],
      ["ARTISTS", "Mora"],
      ["ARTISTS", "JHAYCO"],
    ]);
    await writeBytes(join(root, "Mora", "artist.png"), PNG);
    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));
    expect((await Effect.runPromise(memory.writes)).sidecars).toMatchObject([
      { artistKey: "mora" },
    ]);

    await Effect.runPromise(scanOnce(memory, [root]));
    await Effect.runPromise(scanOnce(memory, [root], "full"));
    expect((await Effect.runPromise(memory.writes)).sidecars).toEqual([]);
  });

  it("keeps the stored layer when a changed sidecar can't be read or is no image", async () => {
    const root = join(work, "music");
    const portrait = join(root, "Sintel Band", "artist.png");

    await writeArtistFolder(root);
    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));
    const stored = await Effect.runPromise(memory.sidecars);

    await Effect.runPromise(memory.writes);
    const oversized = new Uint8Array(12 * 1024 * 1024 + 1);

    oversized.set(PNG);

    await writeBytes(portrait, new TextEncoder().encode("half a copy"));
    await Effect.runPromise(scanOnce(memory, [root]));
    await writeBytes(portrait, oversized);
    await Effect.runPromise(scanOnce(memory, [root]));

    // Gone after the walk listed it, as when a share drops mid-scan.
    const vanishing: MemoryCatalog = {
      ...memory,
      catalog: {
        ...memory.catalog,
        knownArtistSidecars: Effect.promise(() => removeDirectory(portrait)).pipe(
          Effect.andThen(memory.catalog.knownArtistSidecars),
        ),
      },
    };

    await writeBytes(portrait, Uint8Array.from([...PNG, 1]));
    await Effect.runPromise(scanOnce(vanishing, [root]));

    expect((await Effect.runPromise(memory.writes)).sidecars).toEqual([]);
    expect(await Effect.runPromise(memory.sidecars)).toEqual(stored);

    await writeBytes(portrait, Uint8Array.from([...PNG, 1, 2]));
    await Effect.runPromise(scanOnce(memory, [root]));
    expect((await Effect.runPromise(memory.writes)).sidecars).toHaveLength(1);
  });

  it("syncs a good banner once beside a portrait that is no image", async () => {
    const root = join(work, "music");

    await writeArtistFolder(root);
    await writeBytes(join(root, "Sintel Band", "artist.png"), new TextEncoder().encode("<html>"));
    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));
    const [update] = (await Effect.runPromise(memory.writes)).sidecars;

    expect(update?.portrait).toBeNull();
    expect(update?.cover?.key).toMatch(/^Sintel Band\/banner\.png:/u);

    await Effect.runPromise(scanOnce(memory, [root]));
    expect((await Effect.runPromise(memory.writes)).sidecars).toEqual([]);
  });

  it("stops without marking anything missing when a folder does not let it look at its files", async () => {
    const root = join(work, "music");
    const blocked = join(root, "blocked");

    await writeSong(join(root, "Song.flac"), { seconds: 1 });
    await writeSong(join(blocked, "Still here.flac"), { seconds: 1 });

    const memory = await Effect.runPromise(memoryCatalog);

    await Effect.runPromise(scanOnce(memory, [root]));
    await setMode(blocked, 0o444);

    const failed = await Effect.runPromise(Effect.flip(scanOnce(memory, [root])));

    await setMode(blocked, 0o755);

    expect(failed).toBeInstanceOf(LibraryUnavailable);
    expect(failed.message).toContain("permission denied");
    expect((await Effect.runPromise(memory.writes)).missing).toEqual([]);
  });

  it("leaves out PHOTOS_DIR, where Lar keeps files of its own", async () => {
    await writeSong(join(work, "Song.flac"), { seconds: 1 });
    await writeSong(join(work, "photos", "originals", "Private.flac"), { seconds: 1 });

    const memory = await Effect.runPromise(memoryCatalog);

    expect(await Effect.runPromise(scanOnce(memory, [work]))).toMatchObject({ files: 1 });
  });

  it("passes over links that lead nowhere, back to themselves, or where it may not go", async () => {
    const root = join(work, "music");
    const closed = join(work, "closed");

    await writeSong(join(root, "Song.flac"), { seconds: 1 });
    await writeSong(join(closed, "Private.flac"), { seconds: 1 });
    await linkTo(join(closed, "Private.flac"), join(root, "Closed.flac"));
    await linkTo(join(root, "gone.flac"), join(root, "Dangling.flac"));
    await linkTo(join(root, "Loop.flac"), join(root, "Loop.flac"));

    await setMode(closed, 0);

    const memory = await Effect.runPromise(memoryCatalog);
    const scanned = await Effect.runPromiseExit(scanOnce(memory, [root]));

    await setMode(closed, 0o755);

    expect(scanned).toMatchObject({ value: { files: 1 } });
  });
});
