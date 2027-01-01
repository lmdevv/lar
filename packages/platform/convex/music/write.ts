import type { TimingTransform } from "@lar-media/contracts/timing-transform";
import type {
  IndexNames,
  NamedTableInfo,
  PaginationOptions,
  OrderedQuery,
  PaginationResult,
  QueryInitializer,
  WithoutSystemFields,
} from "convex/server";
import { compareValues, getDocumentSize } from "convex/values";
import type { Value } from "convex/values";

import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { inOrder } from "../core/lib/inOrder";
import { paginate } from "../core/lib/paginate";
import type { IndexedList } from "../core/lib/paginate";
import { cost, lyricsCost } from "./budget";
import type { Cost, Meter } from "./budget";
import {
  TABLE_BYTES,
  artHashWithin,
  creditsWithin,
  fingerprint,
  fitAlbum,
  fitArtist,
  fitArtistArtwork,
  fitCredit,
  keyWithin,
  nameWithin,
  providerApiKeyWithin,
  resolvedWithin,
  fitLrclibLyrics,
  descriptionWithin,
  fitListen,
  fitPlay,
  fitTrack,
  labelWithin,
  playlistNameWithin,
  sameLyrics,
} from "./fit";
import type { musicTables } from "./schema";
import { moveTotals } from "./totals";
import type { Moved } from "./totals";
import type {
  ArtistArtworkSource,
  ArtistArtworkStatus,
  LocalLyricSet,
  LrclibAnswer,
} from "./validators";

/**
 * The music store: the only module that reads or writes the music tables, the catalog's, its
 * artist credits, and the per-person ones (playlists, likes, plays and their listening stats, the
 * listening log, the queue), in a mutation that writes them. Every insert, patch, and delete goes
 * through here, and each keeps the document within its bound in `fit.ts` (ADR 0024), so reads may
 * reserve those bounds (ADR 0005). The store sets each new row's tie. It charges its meter for each
 * read and write as it makes it, at the size of the documents Convex reads: a query reads each
 * document it returns, and a patch or a delete reads the document again before it writes. A caller
 * holds no other database handle for the music tables, so no read or write goes uncharged.
 * `catalog.ts` decides counts and totals: it is the one caller that changes which tracks a library
 * holds.
 */

type Db = MutationCtx["db"];

export type MusicTable = keyof typeof musicTables;

type Info<T extends MusicTable> = NamedTableInfo<DataModel, T>;

/** A query over one music table, built from its start. */
export type Select<T extends MusicTable> = (
  table: QueryInitializer<Info<T>>,
) => OrderedQuery<Info<T>>;

/** The music tables whose rows carry a tie the store sets. */
type TiedTable =
  | "artists"
  | "albums"
  | "tracks"
  | "trackArtists"
  | "albumArtists"
  | "playlists"
  | "playlistItems"
  | "playQueueEntries";

type Fields<T extends TiedTable> = Omit<WithoutSystemFields<Doc<T>>, "tie">;

/** Fields a patch writes, as Convex's `db.patch` takes them: `undefined` removes a field. */
type Patch<Document> = {
  [Field in keyof Document]?: undefined extends Document[Field]
    ? Document[Field] | undefined
    : Document[Field];
};

/** The fields of a playlist a write changes: its name, description, counts, or change time. */
export type PlaylistChanges = Partial<
  Pick<Fields<"playlists">, "name" | "description" | "trackCount" | "durationMs" | "updatedAt">
>;

/** A row as the store wrote it, which a call keeps instead of reading it again. */
export type Stored<T extends "artists" | "albums" | "tracks" | "artistCredits"> = Omit<
  Doc<T>,
  "_creationTime"
>;

/** The listening stats tables: one row per person and song, album, or artist (`listening.ts`). */
export type ListeningTable = "trackPlays" | "albumPlays" | "artistPlays";

/** What a listening stats row keeps of its person's plays: how many, the latest, and their rank. */
export type ListeningTally = Pick<Doc<ListeningTable>, "count" | "lastPlayedAt" | "rank">;

/** What a play moves on a listening stats row of `T`: its tally, and a song's `often`. */
export type ListeningFields<T extends ListeningTable> = Omit<
  WithoutSystemFields<Doc<T>>,
  "userId" | "trackId" | "albumId" | "artistId"
>;

/** Reading `bytes` of documents through one index range. */
const readCost = (bytes: number): Cost => cost(1, 0, bytes);

const insertCost = (bytes: number): Cost => cost(0, 1, 0, bytes);

/** Patching a document of `before` bytes into one of `after`: Convex reads it, then writes it. */
const patchCost = (before: number, after: number): Cost => cost(1, 1, before, after);

/** Deleting a document of `bytes`: Convex reads it, then writes its removal. */
const deleteCost = (bytes: number): Cost => cost(1, 1, bytes, 0);

/** What store work costs at most, with every document at its table's bound (`fit.ts`). */
export const atBound = {
  read: (table: MusicTable, rows = 1): Cost => readCost(rows * TABLE_BYTES[table]),
  patch: (table: MusicTable): Cost => patchCost(TABLE_BYTES[table], TABLE_BYTES[table]),
  delete: (table: MusicTable): Cost => deleteCost(TABLE_BYTES[table]),
  /** Walking the lyric sets of `rows` lyrics rows (`lyricsCost`). */
  lyrics: (rows: number): Cost => lyricsCost(rows * TABLE_BYTES.localLyrics),
} as const;

/**
 * The lyrics rows a track's write reads (`MusicStore.writeLyrics`): its one row, and a second a
 * defect left beside it, which the write deletes.
 */
export const LYRICS_ROWS_READ = 2;

/** A counter shard row of a library's totals, in Convex's measure: a short name and two numbers. */
const COUNTER_BYTES = 256;

/** Moving a library's five totals: each reads one shard and patches or inserts it. */
const TOTALS_COST = cost(10, 5, 5 * 2 * COUNTER_BYTES, 5 * COUNTER_BYTES);

/** A tie for a new row: unique, and never changed after its insert (ADR 0005). */
const newTie = (): string => crypto.randomUUID();

/** Fields accepted by `MusicStore.setArtistArtworkSettings`; undefined keys keep their existing value. */
export interface ArtistArtworkSettingsUpdate {
  readonly remote: boolean;
  readonly audioDbApiKey?: string | null | undefined;
  readonly fanartApiKey?: string | null | undefined;
}

export interface MusicStore {
  /** What the store's mutation has spent, every read and write of the store charged. */
  readonly meter: Meter;
  readonly get: <T extends MusicTable>(table: T, id: Id<T>) => Promise<Doc<T> | null>;
  readonly first: <T extends MusicTable>(table: T, select: Select<T>) => Promise<Doc<T> | null>;
  /** The one row a query finds, or null; a second row is a defect, and throws. */
  readonly unique: <T extends MusicTable>(table: T, select: Select<T>) => Promise<Doc<T> | null>;
  readonly take: <T extends MusicTable>(
    table: T,
    select: Select<T>,
    count: number,
  ) => Promise<ReadonlyArray<Doc<T>>>;
  /** A page of a list, as `core/lib/paginate.ts` reads it. */
  readonly paginate: <T extends MusicTable, Index extends IndexNames<Info<T>>>(
    list: IndexedList<T, Index>,
    options: PaginationOptions,
  ) => Promise<PaginationResult<Doc<T>>>;

  readonly insertArtist: (fields: Fields<"artists">) => Promise<Stored<"artists">>;
  readonly setArtistArt: (id: Id<"artists">, artHash: string | null) => Promise<void>;
  /** Writes an artist's effective dedicated portrait and cover banner fields. */
  readonly setArtistResolvedArtwork: (
    id: Id<"artists">,
    artwork: {
      readonly portraitHash: string | null;
      readonly portraitSource: ArtistArtworkSource | null;
      readonly coverHash: string | null;
      readonly coverSource: ArtistArtworkSource | null;
    },
  ) => Promise<void>;
  /** Writes an artist's albums and tracks on disk that credit them. */
  readonly setArtistCounts: (
    id: Id<"artists">,
    counts: Required<Pick<Fields<"artists">, "albumCount" | "trackCount" | "explicitTrackCount">>,
  ) => Promise<void>;
  readonly deleteArtist: (id: Id<"artists">) => Promise<void>;

  /**
   * Inserts or patches the `(artistId, slot, source)` artwork layer row, and answers the hashes it
   * replaced.
   */
  readonly upsertArtistArtworkLayer: (
    fields: WithoutSystemFields<Doc<"artistArtwork">>,
  ) => Promise<ReadonlyArray<string>>;
  readonly deleteArtistArtworkLayer: (id: Id<"artistArtwork">) => Promise<void>;
  /** Inserts or replaces the `artistArtworkLookups` row for `artistId`. */
  readonly writeArtistArtworkLookup: (
    artistId: Id<"artists">,
    libraryId: Id<"libraries">,
    row: {
      readonly revision: string;
      readonly checkedAt: number;
      readonly status: ArtistArtworkStatus;
    },
  ) => Promise<void>;
  /** Deletes all `artistArtworkLookups` rows for `artistId`. */
  readonly deleteArtistArtworkLookup: (artistId: Id<"artists">) => Promise<void>;
  readonly deleteArtistArtworkLookupById: (id: Id<"artistArtworkLookups">) => Promise<void>;
  /** Updates the singleton `artistArtworkSettings` row; omitted API keys keep their existing value. */
  readonly setArtistArtworkSettings: (fields: ArtistArtworkSettingsUpdate) => Promise<void>;

  readonly insertAlbum: (fields: Fields<"albums">) => Promise<Stored<"albums">>;
  /** Writes an album's artwork, and the year and genre a later track filled in. */
  readonly setAlbumTags: (
    id: Id<"albums">,
    tags: Pick<Fields<"albums">, "artHash" | "year" | "genre">,
  ) => Promise<void>;
  readonly setAlbumCounts: (
    id: Id<"albums">,
    counts: Pick<Fields<"albums">, "trackCount" | "durationMs" | "explicitTotals">,
  ) => Promise<void>;
  /** Writes whom an album credits, and the album artist, and its key, it files under. */
  readonly setAlbumCredits: (
    id: Id<"albums">,
    credits: Required<
      Pick<Fields<"albums">, "artistId" | "artistName" | "artistKey" | "credits" | "creditsTagged">
    >,
  ) => Promise<void>;
  readonly deleteAlbum: (id: Id<"albums">) => Promise<void>;

  /**
   * Inserts a track with its own lyrics, already fitted (`fitLyrics`). A new track's id is one no
   * lyrics row can point at yet, so its lyrics are inserted without a read. It charges walking
   * the sets (`lyricsCost`) at the size of the row it inserts.
   */
  readonly insertTrack: (
    fields: Fields<"tracks">,
    sets: ReadonlyArray<LocalLyricSet>,
  ) => Promise<Id<"tracks">>;
  /** Writes every field of a track but its tie, as a scan read the file again. */
  readonly writeTrack: (id: Id<"tracks">, fields: Fields<"tracks">) => Promise<void>;
  readonly setTrackMissing: (id: Id<"tracks">) => Promise<void>;
  /** Marks an older song accounted for in the explicit totals. */
  readonly setTrackExplicitCounted: (id: Id<"tracks">) => Promise<void>;
  /** Writes whom a track credits, as its credit strings resolve now. */
  readonly setTrackCredits: (
    id: Id<"tracks">,
    credits: Required<Pick<Fields<"tracks">, "artistId" | "credits">>,
  ) => Promise<void>;
  /** Writes what a track keeps about its own lyrics. */
  readonly setTrackLyrics: (
    id: Id<"tracks">,
    lyrics: Pick<
      Fields<"tracks">,
      "lyricsFiles" | "lyricsReader" | "lyricsBytes" | "lyricsHash" | "lyricsSynced"
    >,
  ) => Promise<void>;
  readonly deleteTrack: (id: Id<"tracks">) => Promise<void>;
  /**
   * Makes `sets`, already fitted (`fitLyrics`), a stored track's own lyrics: it reads the track's
   * lyrics row, then patches it when its sets differ, deletes it for no sets, or inserts one. It
   * goes by the row, never by what the track keeps of it, so a row changed by anything else is
   * repaired, and the same sets again change nothing. It reads up to
   * `LYRICS_ROWS_READ` rows and deletes the second, so a track left with two rows has one again
   * after its next write. It compares by the sets' shape (`sameLyrics`), and charges walking each
   * row it read, and the new sets at the size of the row they match or are written as
   * (`lyricsCost`).
   */
  readonly writeLyrics: (
    trackId: Id<"tracks">,
    sets: ReadonlyArray<LocalLyricSet>,
  ) => Promise<void>;

  /**
   * Makes `answer` LRCLIB's answer for a track at `revision`, replacing any older one, within the
   * row's bound: found lyrics keep their leading sets that fit (`fitLrclibLyrics`), and an answer
   * left with none is stored as a miss. It reads up to `LYRICS_ROWS_READ` rows and deletes the
   * second, and charges walking the sets of each row it read and of the row it writes
   * (`lyricsCost`). Answers the status it stored.
   */
  readonly writeLrclibLyrics: (
    trackId: Id<"tracks">,
    row: { readonly revision: string; readonly checkedAt: number; readonly answer: LrclibAnswer },
  ) => Promise<LrclibAnswer["status"]>;
  /** Deletes a track's LRCLIB answer, and a second row a defect left beside it. */
  readonly deleteLrclibLyrics: (trackId: Id<"tracks">) => Promise<void>;
  /** Sets or clears a track's non-destructive lyric timing transform (`lyricTimings`). */
  readonly setLyricTiming: (trackId: Id<"tracks">, timing: TimingTransform | null) => Promise<void>;
  /** Deletes a track's lyric timing transform, and any duplicate row. */
  readonly deleteLyricTiming: (trackId: Id<"tracks">) => Promise<void>;
  /** Turns LRCLIB lookups on or off (`lyricsSettings`), deleting a second row a defect left. */
  readonly setRemoteLyrics: (remote: boolean) => Promise<void>;

  /** Inserts a credit string a library's tags name, with its names within their maximums. */
  readonly insertCredit: (
    fields: WithoutSystemFields<Doc<"artistCredits">>,
  ) => Promise<Stored<"artistCredits">>;
  readonly setCreditUses: (id: Id<"artistCredits">, uses: number) => Promise<void>;
  /** Writes how a credit string resolves now. */
  readonly setCreditArtists: (
    id: Id<"artistCredits">,
    artists: ReadonlyArray<string>,
  ) => Promise<void>;
  readonly deleteCredit: (id: Id<"artistCredits">) => Promise<void>;
  readonly insertCreditPart: (fields: WithoutSystemFields<Doc<"creditParts">>) => Promise<void>;
  readonly deleteCreditPart: (id: Id<"creditParts">) => Promise<void>;
  readonly insertCreditTrack: (fields: WithoutSystemFields<Doc<"creditTracks">>) => Promise<void>;
  readonly deleteCreditTrack: (id: Id<"creditTracks">) => Promise<void>;
  /** Writes a manager's correction of a credit string, inserting it or changing its mode. */
  readonly setCreditOverride: (
    existing: Id<"creditOverrides"> | null,
    fields: WithoutSystemFields<Doc<"creditOverrides">>,
  ) => Promise<void>;
  readonly deleteCreditOverride: (id: Id<"creditOverrides">) => Promise<void>;

  readonly insertTrackArtist: (fields: Fields<"trackArtists">) => Promise<void>;
  readonly setTrackArtist: (
    id: Id<"trackArtists">,
    titleKey: string,
    artHash: string | null,
  ) => Promise<void>;
  readonly deleteTrackArtist: (id: Id<"trackArtists">) => Promise<void>;
  readonly insertAlbumArtist: (fields: Fields<"albumArtists">) => Promise<void>;
  /** Writes the year an album's artist link orders by. */
  readonly setAlbumArtistYear: (id: Id<"albumArtists">, year: number | null) => Promise<void>;
  readonly deleteAlbumArtist: (id: Id<"albumArtists">) => Promise<void>;

  /**
   * Moves a library's album, artist, and duration totals (`totals.ts`). It runs at a call's end,
   * after the batch's last item, so a call reserves it in the work it charges before its first.
   */
  readonly moveTotals: (libraryId: Id<"libraries">, moved: Moved) => Promise<void>;

  /** Inserts a person's playlist with its name and description within their maximums. */
  readonly insertPlaylist: (fields: Fields<"playlists">) => Promise<Id<"playlists">>;
  /** Writes a playlist's name, description, counts, or change time. */
  readonly setPlaylist: (id: Id<"playlists">, fields: PlaylistChanges) => Promise<void>;
  /** Hands a shared playlist to a new owner when the previous owner's account is deleted. */
  readonly transferPlaylistOwner: (id: Id<"playlists">, ownerId: Id<"users">) => Promise<void>;
  readonly deletePlaylist: (id: Id<"playlists">) => Promise<void>;
  readonly insertPlaylistItem: (fields: Fields<"playlistItems">) => Promise<Id<"playlistItems">>;
  readonly setPlaylistItemPosition: (id: Id<"playlistItems">, position: number) => Promise<void>;
  readonly deletePlaylistItem: (id: Id<"playlistItems">) => Promise<void>;

  readonly insertLike: (fields: WithoutSystemFields<Doc<"likes">>) => Promise<Id<"likes">>;
  readonly deleteLike: (id: Id<"likes">) => Promise<void>;
  readonly insertPlay: (fields: WithoutSystemFields<Doc<"plays">>) => Promise<Id<"plays">>;
  readonly deletePlay: (id: Id<"plays">) => Promise<void>;
  /** Marks a play stored before the listening stats as in them now (`listening.ts`). */
  readonly setPlayCounted: (id: Id<"plays">) => Promise<void>;
  /** Inserts a person's listening stats row for a song, an album, or an artist. */
  readonly insertListening: <T extends ListeningTable>(
    table: T,
    fields: WithoutSystemFields<Doc<T>>,
  ) => Promise<void>;
  /** Writes what a listening stats row keeps of its plays. */
  readonly setListening: <T extends ListeningTable>(
    table: T,
    id: Id<T>,
    fields: ListeningFields<T>,
  ) => Promise<void>;
  readonly deleteListening: <T extends ListeningTable>(table: T, id: Id<T>) => Promise<void>;
  /** Writes how a start ended in a person's listening log. */
  readonly insertListen: (fields: WithoutSystemFields<Doc<"listens">>) => Promise<Id<"listens">>;
  readonly deleteListen: (id: Id<"listens">) => Promise<void>;

  readonly insertStation: (
    fields: WithoutSystemFields<Doc<"radioStations">>,
  ) => Promise<Id<"radioStations">>;
  readonly updateStation: (
    id: Id<"radioStations">,
    fields: Omit<WithoutSystemFields<Doc<"radioStations">>, "ownerId" | "previewUntil">,
  ) => Promise<void>;
  /** Hands a shared radio station to a new owner when the previous owner's account is deleted. */
  readonly transferStationOwner: (id: Id<"radioStations">, ownerId: Id<"users">) => Promise<void>;
  readonly deleteStation: (id: Id<"radioStations">) => Promise<void>;
  readonly insertFavorite: (
    fields: WithoutSystemFields<Doc<"radioFavorites">>,
  ) => Promise<Id<"radioFavorites">>;
  readonly deleteFavorite: (id: Id<"radioFavorites">) => Promise<void>;
  readonly insertRecentStation: (
    fields: WithoutSystemFields<Doc<"radioRecentStations">>,
  ) => Promise<Id<"radioRecentStations">>;
  readonly deleteRecentStation: (id: Id<"radioRecentStations">) => Promise<void>;

  readonly insertTimer: (
    fields: WithoutSystemFields<Doc<"musicSleepTimers">>,
  ) => Promise<Id<"musicSleepTimers">>;
  readonly deleteTimer: (id: Id<"musicSleepTimers">) => Promise<void>;

  readonly insertQueue: (
    fields: WithoutSystemFields<Doc<"playQueues">>,
  ) => Promise<Id<"playQueues">>;
  /**
   * Writes a queue's generation, current entry, count, or how it plays on, and moves its revision
   * on from the one `queue` holds. Answers the revision written.
   */
  readonly setQueue: (
    queue: Pick<Doc<"playQueues">, "_id" | "revision">,
    fields: Partial<Omit<WithoutSystemFields<Doc<"playQueues">>, "revision">>,
  ) => Promise<number>;
  /** Deletes a second queue row a defect left beside a person's one queue. */
  readonly deleteQueue: (id: Id<"playQueues">) => Promise<void>;
  readonly insertQueueEntry: (
    fields: Fields<"playQueueEntries">,
  ) => Promise<Id<"playQueueEntries">>;
  /** Writes where a queue entry plays, and where it goes back to when shuffle turns off. */
  readonly setQueueEntryOrder: (
    id: Id<"playQueueEntries">,
    orders: Partial<Pick<Fields<"playQueueEntries">, "order" | "listOrder">>,
  ) => Promise<void>;
  readonly deleteQueueEntry: (id: Id<"playQueueEntries">) => Promise<void>;
}

/** The music store over `db`, charging `meter` for each read and write. */
export const musicStore = (db: Db, meter: Meter): MusicStore => {
  /**
   * The latest version of each document the store read or wrote, and its size, which a patch or
   * a delete reads again.
   */
  const known = new Map<string, { readonly doc: Record<string, Value>; readonly bytes: number }>();

  /** What Convex reads of the document `id` before it writes it: its bound when unknown. */
  const bytesOf = (table: MusicTable, id: string): number =>
    known.get(id)?.bytes ?? TABLE_BYTES[table];

  /** Charges walking the lyric sets of the lyrics row `id` as the store last read or wrote it. */
  const walked = (id: string): void => {
    meter.charge(lyricsCost(bytesOf("localLyrics", id)));
  };

  /** Charges walking the LRCLIB sets of the row `id` as the store last read or wrote it. */
  const lrclibWalked = (id: string): void => {
    meter.charge(lyricsCost(bytesOf("lrclibLyrics", id)));
  };

  const read = (rows: ReadonlyArray<Record<string, Value> & { readonly _id: string }>): void => {
    const bytes = rows.reduce((sum, row) => {
      const size = getDocumentSize(row);

      known.set(row._id, { doc: row, bytes: size });

      return sum + size;
    }, 0);

    meter.charge(readCost(bytes));
  };

  const select = <T extends MusicTable>(table: T, query: Select<T>): OrderedQuery<Info<T>> => {
    const start: QueryInitializer<Info<T>> = db.query(table);

    return query(start);
  };

  const take = async <T extends MusicTable>(table: T, query: Select<T>, count: number) => {
    const rows = await select(table, query).take(count);

    read(rows);

    return rows;
  };

  const insert = async <T extends MusicTable>(
    table: T,
    fields: WithoutSystemFields<Doc<T>>,
  ): Promise<Id<T>> => {
    const id = await db.insert(table, fields);
    const bytes = getDocumentSize(fields);

    known.set(id, { doc: { ...fields, _id: id }, bytes });
    meter.charge(insertCost(bytes));

    return id;
  };

  const patch = async <T extends MusicTable>(
    table: T,
    id: Id<T>,
    fields: Patch<Doc<T>>,
  ): Promise<void> => {
    const before = known.get(id);

    await db.patch(table, id, fields);

    if (before === undefined) {
      meter.charge(patchCost(TABLE_BYTES[table], TABLE_BYTES[table]));

      return;
    }

    const doc = { ...before.doc, ...fields };
    const bytes = getDocumentSize(doc);

    known.set(id, { doc, bytes });
    meter.charge(patchCost(before.bytes, bytes));
  };

  const remove = async <T extends MusicTable>(table: T, id: Id<T>): Promise<void> => {
    const bytes = bytesOf(table, id);

    await db.delete(table, id);
    known.delete(id);
    meter.charge(deleteCost(bytes));
  };

  /** A track's LRCLIB rows: its one, and a second a defect left beside it. */
  const lrclibRows = (trackId: Id<"tracks">) =>
    take(
      "lrclibLyrics",
      (q) => q.withIndex("by_track", (index) => index.eq("trackId", trackId)),
      LYRICS_ROWS_READ,
    );

  return {
    meter,
    get: async (table, id) => {
      const row = await db.get(table, id);

      read(row === null ? [] : [row]);

      return row;
    },
    first: async (table, query) => (await take(table, query, 1))[0] ?? null,
    unique: async (table, query) => {
      const row = await select(table, query).unique();

      read(row === null ? [] : [row]);

      return row;
    },
    take,
    paginate: async (list, options) => {
      const found = await paginate(db, list, options);

      read(found.page);

      return found;
    },

    insertArtist: async (fields) => {
      const stored = fitArtist({ ...fields, tie: newTie() });

      return { ...stored, _id: await insert("artists", stored) };
    },
    setArtistArt: (id, artHash) => patch("artists", id, { artHash: artHashWithin(artHash) }),
    setArtistResolvedArtwork: (id, artwork) =>
      patch("artists", id, {
        portraitHash: artHashWithin(artwork.portraitHash),
        portraitSource: artwork.portraitSource,
        coverHash: artHashWithin(artwork.coverHash),
        coverSource: artwork.coverSource,
      }),
    setArtistCounts: (id, counts) => patch("artists", id, counts),
    deleteArtist: (id) => remove("artists", id),

    upsertArtistArtworkLayer: async (fields) => {
      const fitted = fitArtistArtwork(fields);

      const rows = await take(
        "artistArtwork",
        (q) =>
          q.withIndex("by_artist", (index) =>
            index
              .eq("artistId", fitted.artistId)
              .eq("slot", fitted.slot)
              .eq("source", fitted.source),
          ),
        LYRICS_ROWS_READ,
      );

      const [row, ...extra] = rows;
      const released: Array<string> = [];

      await inOrder(extra, async (one) => {
        if (one.artHash !== fitted.artHash) released.push(one.artHash);

        await remove("artistArtwork", one._id);
      });

      if (row === undefined) {
        await insert("artistArtwork", fitted);

        return released;
      }

      if (row.artHash !== fitted.artHash) released.push(row.artHash);

      await patch("artistArtwork", row._id, {
        libraryId: fitted.libraryId,
        artHash: fitted.artHash,
        sidecarKey: fitted.sidecarKey,
        provider: fitted.provider,
        updatedAt: fitted.updatedAt,
      });

      return released;
    },
    deleteArtistArtworkLayer: (id) => remove("artistArtwork", id),
    writeArtistArtworkLookup: async (artistId, libraryId, { revision, checkedAt, status }) => {
      const rows = await take(
        "artistArtworkLookups",
        (q) => q.withIndex("by_artist", (index) => index.eq("artistId", artistId)),
        LYRICS_ROWS_READ,
      );

      const [row, ...extra] = rows;

      await inOrder(extra, (one) => remove("artistArtworkLookups", one._id));

      const fields = { artistId, libraryId, revision, checkedAt, status };

      if (row === undefined) {
        await insert("artistArtworkLookups", fields);
      } else {
        await patch("artistArtworkLookups", row._id, fields);
      }
    },
    deleteArtistArtworkLookup: async (artistId) => {
      const rows = await take(
        "artistArtworkLookups",
        (q) => q.withIndex("by_artist", (index) => index.eq("artistId", artistId)),
        LYRICS_ROWS_READ,
      );

      await inOrder(rows, (one) => remove("artistArtworkLookups", one._id));
    },
    deleteArtistArtworkLookupById: (id) => remove("artistArtworkLookups", id),
    setArtistArtworkSettings: async (fields) => {
      const [row, ...extra] = await take("artistArtworkSettings", (q) => q, LYRICS_ROWS_READ);

      await inOrder(extra, (one) => remove("artistArtworkSettings", one._id));

      const nextAudioDb =
        fields.audioDbApiKey === undefined
          ? (row?.audioDbApiKey ?? null)
          : providerApiKeyWithin(fields.audioDbApiKey);

      const nextFanart =
        fields.fanartApiKey === undefined
          ? (row?.fanartApiKey ?? null)
          : providerApiKeyWithin(fields.fanartApiKey);

      const keysChanged =
        (row?.audioDbApiKey ?? null) !== nextAudioDb || (row?.fanartApiKey ?? null) !== nextFanart;

      const next: WithoutSystemFields<Doc<"artistArtworkSettings">> = {
        remote: fields.remote,
        audioDbApiKey: nextAudioDb,
        fanartApiKey: nextFanart,
      };

      if (keysChanged) next.keysChangedAt = Date.now();

      if (row === undefined) await insert("artistArtworkSettings", next);
      else if (keysChanged || row.remote !== next.remote) {
        await patch("artistArtworkSettings", row._id, next);
      }
    },

    insertAlbum: async (fields) => {
      const stored = fitAlbum({ ...fields, tie: newTie() });

      return { ...stored, _id: await insert("albums", stored) };
    },
    setAlbumTags: (id, tags) =>
      patch("albums", id, {
        artHash: artHashWithin(tags.artHash),
        year: tags.year,
        genre: labelWithin(tags.genre),
      }),
    setAlbumCounts: (id, counts) => patch("albums", id, counts),
    setAlbumCredits: (id, credits) =>
      patch("albums", id, {
        ...credits,
        artistName: nameWithin(credits.artistName),
        artistKey: keyWithin(credits.artistKey),
        credits: creditsWithin(credits.credits),
      }),
    deleteAlbum: (id) => remove("albums", id),

    insertTrack: async (fields, sets) => {
      const trackId = await insert("tracks", fitTrack({ ...fields, tie: newTie() }));

      if (sets.length > 0) walked(await insert("localLyrics", { trackId, sets: [...sets] }));

      return trackId;
    },
    writeTrack: (id, fields) => patch("tracks", id, fitTrack(fields)),
    setTrackMissing: (id) => patch("tracks", id, { missing: true }),
    setTrackExplicitCounted: (id) =>
      patch("tracks", id, { explicitCounted: true, explicitCreditsCounted: true }),
    setTrackCredits: (id, credits) =>
      patch("tracks", id, { artistId: credits.artistId, credits: creditsWithin(credits.credits) }),
    setTrackLyrics: (id, lyrics) =>
      patch("tracks", id, { ...lyrics, lyricsFiles: fingerprint(lyrics.lyricsFiles) }),
    deleteTrack: (id) => remove("tracks", id),
    writeLyrics: async (trackId, sets) => {
      const rows = await take(
        "localLyrics",
        (q) => q.withIndex("by_track", (index) => index.eq("trackId", trackId)),
        LYRICS_ROWS_READ,
      );

      const [row, ...extra] = rows;

      // Convex decoded the rows it read; the new sets are walked once more below, as the row they
      // match, or the row they are written as.
      for (const one of rows) walked(one._id);

      await inOrder(extra, (one) => remove("localLyrics", one._id));

      if (row === undefined) {
        if (sets.length > 0) walked(await insert("localLyrics", { trackId, sets: [...sets] }));

        return;
      }

      if (sets.length === 0) {
        await remove("localLyrics", row._id);
      } else if (sameLyrics(row.sets, sets)) {
        walked(row._id);
      } else {
        await patch("localLyrics", row._id, { sets: [...sets] });
        walked(row._id);
      }
    },

    writeLrclibLyrics: async (trackId, { revision, checkedAt, answer }) => {
      const rows = await lrclibRows(trackId);
      const [row, ...extra] = rows;
      const sets = answer.status === "found" ? fitLrclibLyrics(answer.sets) : [];

      const stored: LrclibAnswer =
        answer.status === "found" && sets.length === 0
          ? { status: "miss" }
          : answer.status === "found"
            ? { ...answer, sets: [...sets] }
            : answer;

      for (const one of rows) lrclibWalked(one._id);

      await inOrder(extra, (one) => remove("lrclibLyrics", one._id));

      const fields = { trackId, revision, checkedAt, answer: stored };

      if (row === undefined) {
        lrclibWalked(await insert("lrclibLyrics", fields));
      } else {
        await patch("lrclibLyrics", row._id, fields);
        lrclibWalked(row._id);
      }

      // Only another answer, or one for other tags, moves the track's `lrclibAt`: a re-check that
      // stores the same answer leaves the track, and every read of it, as it was.
      const unchanged =
        row !== undefined && row.revision === revision && compareValues(row.answer, stored) === 0;

      if (!unchanged) await patch("tracks", trackId, { lrclibAt: checkedAt });

      return stored.status;
    },
    deleteLrclibLyrics: async (trackId) => {
      const rows = await lrclibRows(trackId);

      for (const one of rows) lrclibWalked(one._id);

      await inOrder(rows, (one) => remove("lrclibLyrics", one._id));
    },
    setLyricTiming: async (trackId, timing) => {
      const rows = await take(
        "lyricTimings",
        (q) => q.withIndex("by_track", (index) => index.eq("trackId", trackId)),
        LYRICS_ROWS_READ,
      );

      const [row, ...extra] = rows;

      await inOrder(extra, (one) => remove("lyricTimings", one._id));

      if (timing === null) {
        if (row !== undefined) await remove("lyricTimings", row._id);

        return;
      }

      if (row === undefined) {
        await insert("lyricTimings", { trackId, timing });
      } else {
        await patch("lyricTimings", row._id, { timing });
      }
    },
    deleteLyricTiming: async (trackId) => {
      const rows = await take(
        "lyricTimings",
        (q) => q.withIndex("by_track", (index) => index.eq("trackId", trackId)),
        LYRICS_ROWS_READ,
      );

      await inOrder(rows, (one) => remove("lyricTimings", one._id));
    },
    setRemoteLyrics: async (remote) => {
      const [row, ...extra] = await take("lyricsSettings", (q) => q, LYRICS_ROWS_READ);

      await inOrder(extra, (one) => remove("lyricsSettings", one._id));

      if (row === undefined) await insert("lyricsSettings", { remote });
      else if (row.remote !== remote) await patch("lyricsSettings", row._id, { remote });
    },

    insertCredit: async (fields) => {
      const stored = fitCredit(fields);

      return { ...stored, _id: await insert("artistCredits", stored) };
    },
    setCreditUses: (id, uses) => patch("artistCredits", id, { uses }),
    setCreditArtists: (id, artists) =>
      patch("artistCredits", id, { artists: resolvedWithin(artists).slice() }),
    deleteCredit: (id) => remove("artistCredits", id),
    insertCreditPart: async (fields) => {
      await insert("creditParts", fields);
    },
    deleteCreditPart: (id) => remove("creditParts", id),
    insertCreditTrack: async (fields) => {
      await insert("creditTracks", fields);
    },
    deleteCreditTrack: (id) => remove("creditTracks", id),
    setCreditOverride: async (existing, fields) => {
      const fitted = { ...fields, key: keyWithin(fields.key), text: nameWithin(fields.text) };

      if (existing === null) await insert("creditOverrides", fitted);
      else await patch("creditOverrides", existing, { text: fitted.text, mode: fitted.mode });
    },
    deleteCreditOverride: (id) => remove("creditOverrides", id),

    insertTrackArtist: async (fields) => {
      await insert("trackArtists", { ...fields, tie: newTie() });
    },
    setTrackArtist: (id, titleKey, artHash) => patch("trackArtists", id, { titleKey, artHash }),
    deleteTrackArtist: (id) => remove("trackArtists", id),
    insertAlbumArtist: async (fields) => {
      await insert("albumArtists", { ...fields, tie: newTie() });
    },
    setAlbumArtistYear: (id, year) => patch("albumArtists", id, { year }),
    deleteAlbumArtist: (id) => remove("albumArtists", id),

    moveTotals: async (libraryId, moved) => {
      await moveTotals(db, libraryId, moved);
      meter.charge(TOTALS_COST);
    },

    insertPlaylist: (fields) =>
      insert("playlists", {
        ...fields,
        name: playlistNameWithin(fields.name),
        description: descriptionWithin(fields.description),
        tie: newTie(),
      }),
    setPlaylist: (id, fields) => {
      const fitted: Patch<Doc<"playlists">> = { ...fields };

      if (fields.name !== undefined) fitted.name = playlistNameWithin(fields.name);

      if (fields.description !== undefined) {
        fitted.description = descriptionWithin(fields.description);
      }

      return patch("playlists", id, fitted);
    },
    transferPlaylistOwner: (id, ownerId) => patch("playlists", id, { ownerId }),
    deletePlaylist: (id) => remove("playlists", id),
    insertPlaylistItem: (fields) => insert("playlistItems", { ...fields, tie: newTie() }),
    setPlaylistItemPosition: (id, position) => patch("playlistItems", id, { position }),
    deletePlaylistItem: (id) => remove("playlistItems", id),

    insertLike: (fields) => insert("likes", fields),
    deleteLike: (id) => remove("likes", id),
    insertPlay: (fields) => insert("plays", fitPlay(fields)),
    deletePlay: (id) => remove("plays", id),
    setPlayCounted: (id) => patch("plays", id, { counted: true }),
    insertListening: async (table, fields) => {
      await insert(table, fields);
    },
    setListening: (table, id, fields) => patch<ListeningTable>(table, id, fields),
    deleteListening: (table, id) => remove(table, id),
    insertListen: (fields) => insert("listens", fitListen(fields)),
    deleteListen: (id) => remove("listens", id),

    insertStation: (fields) => insert("radioStations", fields),
    updateStation: (id, fields) => patch("radioStations", id, fields),
    transferStationOwner: (id, ownerId) => patch("radioStations", id, { ownerId }),
    deleteStation: (id) => remove("radioStations", id),
    insertFavorite: (fields) => insert("radioFavorites", fields),
    deleteFavorite: (id) => remove("radioFavorites", id),
    insertRecentStation: (fields) => insert("radioRecentStations", fields),
    deleteRecentStation: (id) => remove("radioRecentStations", id),
    insertTimer: (fields) => insert("musicSleepTimers", fields),
    deleteTimer: (id) => remove("musicSleepTimers", id),
    insertQueue: (fields) => insert("playQueues", fields),
    setQueue: async (queue, fields) => {
      const revision = queue.revision + 1;

      await patch("playQueues", queue._id, { ...fields, revision });

      return revision;
    },
    deleteQueue: (id) => remove("playQueues", id),
    insertQueueEntry: (fields) => insert("playQueueEntries", { ...fields, tie: newTie() }),
    setQueueEntryOrder: (id, orders) => patch("playQueueEntries", id, orders),
    deleteQueueEntry: (id) => remove("playQueueEntries", id),
  };
};
