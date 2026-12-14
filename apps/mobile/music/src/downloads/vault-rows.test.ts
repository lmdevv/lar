import { DatabaseSync } from "node:sqlite";

import { AlbumId, ArtistId, DownloadPinId, LyricsRevision, TrackId } from "./sync/models";
import type { OfflineLyrics } from "./sync/models";
import type { NewLyrics, StoredCopy } from "./sync/plan";
import { VaultChange } from "./sync/vault";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { commitVault, loadVault, prepareVault, readLyrics } from "./vault-rows";
import type { VaultDatabase } from "./vault-rows";

const decodeRows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  ),
);

const sqlite = () => {
  const raw = new DatabaseSync(":memory:");

  const db = {
    execAsync: async (sql) => {
      raw.exec(sql);
    },
    getAllAsync: async (sql, params) => decodeRows(raw.prepare(sql).all(...params)),
    runAsync: async (sql, params) => raw.prepare(sql).run(...params),
    withExclusiveTransactionAsync: async (work) => {
      raw.exec("BEGIN IMMEDIATE");

      try {
        await work(db);
        raw.exec("COMMIT");
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
  } satisfies VaultDatabase;

  return { raw, db };
};

const BEFORE_LYRICS = `
CREATE TABLE copies (
  track_id TEXT PRIMARY KEY NOT NULL,
  rev TEXT NOT NULL,
  profile TEXT NOT NULL,
  file TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  art_hash TEXT,
  track TEXT NOT NULL
);
CREATE TABLE pins (pin_id TEXT PRIMARY KEY NOT NULL, pin TEXT NOT NULL, members TEXT NOT NULL);
CREATE TABLE art (hash TEXT PRIMARY KEY NOT NULL, file TEXT NOT NULL, bytes INTEGER NOT NULL);
CREATE TABLE removals (target_key TEXT PRIMARY KEY NOT NULL, target TEXT NOT NULL);
`;

const SONG = TrackId.make("t1");

const COPY: StoredCopy = {
  track: {
    id: SONG,
    title: "Unfinished Sympathy",
    artist: "Massive Attack",
    artistId: ArtistId.make("artist"),
    album: "Blue Lines",
    albumId: AlbumId.make("blue-lines"),
    trackNumber: 1,
    discNumber: 1,
    durationMs: 308_000,
    codec: "AAC",
    lossless: false,
    bitrate: 96_000,
    sampleRate: 44_100,
    bitDepth: null,
    artUrl: null,
  },
  rev: "r1",
  profile: "original",
  file: "audio/t1.r1.original.m4a",
  bytes: 1234,
  artHash: null,
};

const SYNCED: OfflineLyrics = {
  status: "synced",
  source: "file",
  main: {
    kind: "main",
    lang: null,
    origin: { type: "sidecar", fileName: "sympathy.lrc", format: "lrc" },
    body: {
      type: "synced",
      lines: [
        { text: "Really hurt", startMs: 12_000, endMs: null, words: null, voice: null },
        { text: "You really hurt me", startMs: 15_500, endMs: 18_000, words: null, voice: "v1" },
      ],
    },
  },
  extras: [],
};

const LYRICS: NewLyrics = {
  trackId: SONG,
  rev: LyricsRevision.make("v1-abc"),
  lyrics: SYNCED,
  bytes: 321,
};

const listed = ({ trackId, rev, bytes }: NewLyrics) =>
  new Map([[trackId, { trackId, rev, bytes }]]);

describe("the vault's rows", () => {
  it("list the lyrics they keep, read them by song, and keep them no more once deleted", async () => {
    const { db } = sqlite();
    await prepareVault(db);

    await commitVault(db, VaultChange.PutLyrics({ lyrics: [LYRICS] }));
    expect((await loadVault(db)).lyrics).toEqual(listed(LYRICS));
    expect(await readLyrics(db, SONG)).toEqual({ rev: LYRICS.rev, lyrics: SYNCED });

    const newer = { ...LYRICS, rev: LyricsRevision.make("v1-def") };
    await commitVault(db, VaultChange.PutLyrics({ lyrics: [newer] }));
    expect((await loadVault(db)).lyrics).toEqual(listed(newer));
    expect(await readLyrics(db, SONG)).toEqual({ rev: newer.rev, lyrics: SYNCED });

    await commitVault(db, VaultChange.DeleteLyrics({ trackIds: [SONG] }));
    expect((await loadVault(db)).lyrics.size).toBe(0);
    expect(await readLyrics(db, SONG)).toBeNull();
  });

  it("write and delete many songs' lyrics at once", async () => {
    const { db } = sqlite();
    await prepareVault(db);

    const many = Array.from({ length: 250 }, (_, index) => ({
      ...LYRICS,
      trackId: TrackId.make(`t${String(index)}`),
    }));

    await commitVault(db, VaultChange.PutLyrics({ lyrics: many }));
    expect((await loadVault(db)).lyrics.size).toBe(250);

    await commitVault(
      db,
      VaultChange.DeleteLyrics({ trackIds: many.slice(1).map(({ trackId }) => trackId) }),
    );
    expect([...(await loadVault(db)).lyrics.keys()]).toEqual([TrackId.make("t0")]);
  });

  it("gain a lyrics table in a vault made before it, keeping what it held", async () => {
    const { db, raw } = sqlite();
    raw.exec(BEFORE_LYRICS);
    await commitVault(db, VaultChange.PutCopy({ copy: COPY }));

    await prepareVault(db);
    await commitVault(db, VaultChange.PutLyrics({ lyrics: [LYRICS] }));
    const rows = await loadVault(db);

    expect(rows.copies).toEqual(new Map([[SONG, COPY]]));
    expect(rows.lyrics).toEqual(listed(LYRICS));
  });

  it("delete lyrics that no longer read as lyrics once read, and keep the rest", async () => {
    const { db, raw } = sqlite();
    await prepareVault(db);
    await commitVault(db, VaultChange.PutLyrics({ lyrics: [LYRICS] }));

    raw
      .prepare("INSERT INTO lyrics (track_id, rev, lyrics, bytes) VALUES (?, ?, ?, ?)")
      .run("t2", "v1-xyz", JSON.stringify({ status: "synced", lines: "not lines" }), 10);

    expect(await readLyrics(db, TrackId.make("t2"))).toBeNull();
    expect(raw.prepare("SELECT track_id FROM lyrics").all()).toEqual([{ track_id: "t1" }]);
    expect(await readLyrics(db, SONG)).toEqual({ rev: LYRICS.rev, lyrics: SYNCED });
  });

  it("drop a lyrics listing that no longer reads", async () => {
    const { db, raw } = sqlite();
    await prepareVault(db);
    await commitVault(db, VaultChange.PutLyrics({ lyrics: [LYRICS] }));

    raw
      .prepare("INSERT INTO lyrics (track_id, rev, lyrics, bytes) VALUES (?, ?, ?, ?)")
      .run("t2", "", "{}", 10);

    expect([...(await loadVault(db)).lyrics.keys()]).toEqual([SONG]);
    expect(raw.prepare("SELECT track_id FROM lyrics").all()).toEqual([{ track_id: "t1" }]);
  });

  it("keep pins and copies as before", async () => {
    const { db } = sqlite();
    await prepareVault(db);
    const pinId = DownloadPinId.make("pin");
    const target = { kind: "album", id: AlbumId.make("blue-lines") } as const;

    await commitVault(db, VaultChange.PutCopy({ copy: COPY }));
    await commitVault(
      db,
      VaultChange.PutPin({
        pin: {
          pin: {
            id: pinId,
            target,
            createdAt: 1,
            available: false,
          },
          members: [{ trackId: SONG, state: "fetchable" }],
        },
      }),
    );
    const rows = await loadVault(db);

    expect(rows.copies.get(SONG)).toEqual(COPY);
    expect(rows.pins.get(pinId)?.members).toEqual([{ trackId: SONG, state: "fetchable" }]);
  });

  const collection = {
    pin: {
      id: DownloadPinId.make("collection"),
      target: { kind: "album", id: AlbumId.make("blue-lines") } as const,
      createdAt: 1,
      available: true,
      title: "Blue Lines",
      subtitle: "Massive Attack",
      artUrl: null,
      artHash: null,
    },
    members: [{ trackId: SONG, state: "fetchable" } as const],
  };

  it("refreshes only the pin that requested the manifest", async () => {
    const { db } = sqlite();
    await prepareVault(db);

    const { pin } = collection;
    const refresh = VaultChange.UpdatePin({ pin: collection });
    const requested = { pin: { ...pin, title: "Original" }, members: [] };

    await commitVault(db, VaultChange.PutPin({ pin: requested }));
    await commitVault(db, refresh);
    expect((await loadVault(db)).pins.get(pin.id)).toEqual(collection);

    await commitVault(db, VaultChange.CancelCollection({ pinId: pin.id, keep: [] }));
    await commitVault(db, refresh);
    expect((await loadVault(db)).pins.has(pin.id)).toBe(false);

    const next = { ...requested, pin: { ...requested.pin, createdAt: 2 } };
    await commitVault(db, VaultChange.PutPin({ pin: next }));
    await commitVault(db, refresh);
    expect((await loadVault(db)).pins.get(pin.id)).toEqual(next);
  });

  it("keeps the collection and adds no song pins if cancellation rolls back", async () => {
    const { db, raw } = sqlite();
    await prepareVault(db);

    const song = {
      pin: {
        ...collection.pin,
        id: DownloadPinId.make("song"),
        target: { kind: "track", id: SONG } as const,
      },
      members: collection.members,
    };

    await commitVault(db, VaultChange.PutPin({ pin: collection }));
    raw.exec(`
      CREATE TRIGGER refuse_cancel BEFORE DELETE ON pins
      WHEN OLD.pin_id = 'collection'
      BEGIN SELECT RAISE(ABORT, 'test cancellation failure'); END;
    `);

    await expect(
      commitVault(db, VaultChange.CancelCollection({ pinId: collection.pin.id, keep: [song] })),
    ).rejects.toThrow("test cancellation failure");

    const afterFailure = await loadVault(db);

    expect([...afterFailure.pins.keys()]).toEqual([collection.pin.id]);
    raw.exec("DROP TRIGGER refuse_cancel");
    await commitVault(db, VaultChange.CancelCollection({ pinId: collection.pin.id, keep: [song] }));

    expect([...(await loadVault(db)).pins.keys()]).toEqual([song.pin.id]);
  });
});
