import { StartedPlayback } from "@lar-media/contracts/models/playback";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Data, Effect, Option, Schema, Struct } from "effect";

import type { PlayerEpisode } from "@lar-media/movies-core/catalog";
import { formatRuntime } from "@lar-media/movies-core/format";
import { sortedBy } from "@lar-media/movies-core/sorted-by";
import { formatBytes, formatPercent } from "../owner-format";
import { STORE_FILE, UNREADABLE_STORE_FILE, itemFolder, nextOf } from "./files";

const TitleId = Schema.String.pipe(Schema.brand("Id<titles>"));

const EpisodeId = Schema.String.pipe(Schema.brand("Id<episodes>"));

const FileId = Schema.String.pipe(Schema.brand("Id<mediaFiles>"));

/** A movies file on the core, which names a download (`{ kind: "file", id }`). */
export type FileId = typeof FileId.Type;

const DownloadPhase = Schema.Literals([
  "queued",
  "waitingForWifi",
  "preparing",
  "downloading",
  "ready",
  "interrupted",
  "noSpace",
  "expired",
]);

type DownloadPhase = typeof DownloadPhase.Type;

const KeptSubtitle = Schema.Struct({
  id: Schema.String,
  language: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  forced: Schema.Boolean,
  default: Schema.Boolean,
  hearingImpaired: Schema.Boolean,
});

interface KeptSubtitle extends Schema.Schema.Type<typeof KeptSubtitle> {}

/**
 * What the player needs of a download offline, as `movies.play.start` described its file: the
 * episode, the file with its probe, and where the person had stopped when it was downloaded.
 */
const KeptPlayback = Schema.Struct({
  episode: StartedPlayback.fields.episode,
  file: StartedPlayback.fields.file,
  resumePositionMs: StartedPlayback.fields.resumePositionMs,
});

/** What the player needs of a download offline. */
export interface KeptPlayback extends Schema.Schema.Type<typeof KeptPlayback> {}

const decodeKeptPlayback = Schema.decodeUnknownOption(KeptPlayback);

/** What `movies.play.start` answers. */
export type CoreStart = Awaited<ReturnType<PlatformSdk["movies"]["play"]["start"]>>;

/**
 * The kept playback of `start`, the core's answer to `movies.play.start` for the download's file;
 * none when the media contracts do not describe it. The core lists only files on disk, so the
 * file is never missing.
 */
export const keptPlaybackOf = (
  start: Pick<CoreStart, "episode" | "file" | "resumePositionMs">,
): Option.Option<KeptPlayback> =>
  decodeKeptPlayback({
    episode: start.episode,
    file: { ...start.file, missing: false },
    resumePositionMs: start.resumePositionMs,
  });

const Delivery = Schema.Struct({
  sizeBytes: Schema.Finite,
  container: Schema.Literals(["mp4", "mov"]),
  durationMs: Schema.Finite,
  videoCodec: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  audio: Schema.NullOr(
    Schema.Struct({ streamIndex: Schema.Int, codec: Schema.String, channels: Schema.Int }),
  ),
  subtitles: Schema.Array(KeptSubtitle),
});

/** What the media service delivers for a download. */
export interface Delivery extends Schema.Schema.Type<typeof Delivery> {}

/**
 * What the media service served a download's video from: the quality the core asked for, and the
 * service's strong ETag of the file. With the row's `revision` and the delivery's size and
 * container, it names the file whose first bytes a partial file holds.
 */
const Source = Schema.Struct({ quality: Schema.String, etag: Schema.String });

/** What the media service served a download's video from. */
export interface Source extends Schema.Schema.Type<typeof Source> {}

/** One movie or episode file downloaded, or being downloaded, by the person the store is for. */
export const DownloadRecord = Schema.Struct({
  /** The file, which names the download to the core as `{ kind: "file", id }`. */
  id: FileId,
  titleId: TitleId,
  episodeId: Schema.NullOr(EpisodeId),
  /** The movie's name, or the show's for an episode. */
  titleName: Schema.String,
  /** The movie's runtime; an episode's comes with its playback. */
  runtimeMs: Schema.NullOr(Schema.Finite),
  /** The title's artwork path (`/artwork/<key>?ticket=…`): its backdrop, else its poster. */
  artwork: Schema.NullOr(Schema.String),
  /** Whether `core.downloads.add` took it, so the core's list speaks for it. */
  added: Schema.Boolean,
  /** Milliseconds since the epoch. */
  addedAt: Schema.Finite,
  phase: DownloadPhase,
  /** How far the media service is in preparing it, from 0 to 1. */
  prepared: Schema.Finite,
  receivedBytes: Schema.Finite,
  /** The size to download: the media service's estimate while preparing, then the exact size. */
  totalBytes: Schema.NullOr(Schema.Finite),
  /** The core's revision of the file this copy, or its transfer, holds. */
  revision: Schema.NullOr(Schema.String),
  delivery: Schema.NullOr(Delivery),
  playback: Schema.NullOr(KeptPlayback),
  /**
   * What the video's bytes, kept or in flight, were served from; null before its transfer starts.
   * Main's rows lack it.
   */
  source: Schema.NullOr(Source).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** Why it was interrupted, as people read it. */
  error: Schema.NullOr(Schema.String),
  /** Where this iPhone last stopped playing it. */
  positionMs: Schema.Finite,
  /**
   * Whether the download's own folder was made. Only a removal moves that folder away, so once it
   * was made, a missing folder means the person or the engine removed the download. Main's rows
   * lack the mark.
   */
  hasFolder: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});

/** One movie or episode downloaded, or being downloaded. */
export interface DownloadRecord extends Schema.Schema.Type<typeof DownloadRecord> {}

/** A download whose row says this iPhone holds no copy of its file, such as an expired one. */
export interface EmptyRecord extends DownloadRecord {
  readonly delivery: null;
}

/** Whether `download`'s row says this iPhone holds no copy of its file. */
export const holdsNoCopy = (download: DownloadRecord): download is EmptyRecord =>
  download.delivery === null;

const decodeFileId = Schema.decodeUnknownOption(FileId);

/** `text` as the ID of a movies file, such as one read back from a folder's name. */
export const fileIdOf = (text: string): Option.Option<FileId> => decodeFileId(text);

const PendingViewing = Schema.Struct({
  startedAt: Schema.Finite,
  fromPositionMs: Schema.Finite,
  watchedMs: Schema.Finite,
  utcOffsetMinutes: Schema.Finite,
});

/**
 * One time the player opened a download: when it started on the iPhone's clock, which names it
 * to the server, where the picture first played from, and how long it played.
 */
export interface PendingViewing extends Schema.Schema.Type<typeof PendingViewing> {}

const PendingProgress = Schema.Struct({
  fileId: FileId,
  positionMs: Schema.Finite,
  durationMs: Schema.Finite,
  playedAt: Schema.Finite,
  /** The viewing it belongs to; progress saved without one records no viewing. */
  viewing: Schema.optionalKey(PendingViewing),
});

/** Progress made playing a download, waiting to reach the server. */
export interface PendingProgress extends Schema.Schema.Type<typeof PendingProgress> {}

/** Every download of one person on one server, and its unsent progress. */
export const DownloadStore = Schema.Struct({
  downloads: Schema.Array(DownloadRecord),
  pendingProgress: Schema.Array(PendingProgress),
});

/** Every download of one person on one server. */
export interface DownloadStore extends Schema.Schema.Type<typeof DownloadStore> {}

/** A store with nothing in it. */
export const EMPTY_STORE: DownloadStore = { downloads: [], pendingProgress: [] };

const StoredStore = Schema.fromJsonString(DownloadStore);

/** The store as the JSON of the downloads index. */
export const serializeStore = Schema.encodeSync(StoredStore);

const StoredIndex = Schema.fromJsonString(
  Schema.Struct({
    downloads: Schema.Array(Schema.Unknown),
    pendingProgress: Schema.Array(Schema.Unknown),
  }),
);

const decodeIndex = Schema.decodeUnknownOption(StoredIndex);

const decodeRecord = Schema.decodeUnknownOption(DownloadRecord);

const decodePending = Schema.decodeUnknownOption(PendingProgress);

/** What the text of a downloads index holds. */
export type IndexText = Data.TaggedEnum<{
  /** Not an index, such as one a crash cut short. */
  NotAnIndex: {};
  /**
   * An index with rows this version cannot decode, as after going back from a newer version.
   * `store` holds the rows that did decode; the others still own their folders.
   */
  SomeRows: { readonly store: DownloadStore };
  /** An index whose every row decoded. */
  AllRows: { readonly store: DownloadStore };
}>;

/** Constructors and matchers for `IndexText`. */
export const IndexText = Data.taggedEnum<IndexText>();

/**
 * The index kept in `text`. Each row is read on its own, so one this version cannot decode costs
 * only itself. Unsent progress that does not decode is dropped.
 */
export const parseIndex = (text: string): IndexText =>
  Option.match(decodeIndex(text), {
    onNone: () => IndexText.NotAnIndex(),
    onSome: (index) => {
      const downloads = index.downloads.flatMap((entry) => Option.toArray(decodeRecord(entry)));

      const store: DownloadStore = {
        downloads,
        pendingProgress: index.pendingProgress.flatMap((entry) =>
          Option.toArray(decodePending(entry)),
        ),
      };

      return downloads.length < index.downloads.length
        ? IndexText.SomeRows({ store })
        : IndexText.AllRows({ store });
    },
  });

/** The names in the person's folder that neither the index nor a download of `store` owns. */
export const unowned = (
  store: DownloadStore,
  names: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const owned = new Set([
    STORE_FILE,
    nextOf(STORE_FILE),
    UNREADABLE_STORE_FILE,
    ...store.downloads.map((download) => itemFolder(download.id)),
  ]);

  return names.filter((name) => !owned.has(name));
};

const StoredRecord = Schema.fromJsonString(DownloadRecord);

/** The download kept in `text`, a download's own copy of its row, or none when it does not read. */
export const parseRecord = Schema.decodeUnknownOption(StoredRecord);

const encodeRecord = Schema.encodeSync(StoredRecord);

/** A download as the JSON of its own copy of its row, which sits in its folder. */
export const serializeRecord = (download: DownloadRecord): string =>
  encodeRecord(Struct.assign(download, { hasFolder: true }));

/** What a new download starts from: the file, its title and episode, and how it is shown. */
export type NewDownload = Pick<
  DownloadRecord,
  "id" | "titleId" | "episodeId" | "titleName" | "runtimeMs" | "artwork"
>;

/** A change to the store. */
export type DownloadEvent = Data.TaggedEnum<{
  /** Queues a download; one already kept for the same file is left as it is. */
  Added: { readonly download: NewDownload; readonly at: number };
  /** `core.downloads.add` took it. */
  Confirmed: { readonly id: string };
  /** `movies.play.start` described its file and episode. */
  Described: { readonly id: string; readonly playback: KeptPlayback };
  /** Removed by the person, or by the engine following the core. */
  Removed: { readonly id: string };
  /** The downloads' own folders were made. */
  FoldersMade: { readonly ids: ReadonlyArray<string> };
  /** Waits for Wi-Fi (`wifi`), or for its turn again. */
  Waiting: { readonly id: string; readonly wifi: boolean };
  Preparing: { readonly id: string; readonly progress: number; readonly estimatedBytes: number };
  /**
   * A transfer of `revision`, served from `source`, starts or goes on with `receivedBytes` of it
   * already kept.
   */
  Delivering: {
    readonly id: string;
    readonly delivery: Delivery;
    readonly revision: string;
    readonly source: Source;
    readonly receivedBytes: number;
  };
  Received: { readonly id: string; readonly bytes: number };
  Finished: { readonly id: string };
  Interrupted: { readonly id: string; readonly error: string };
  /**
   * Stopped because this iPhone lacks the space to finish `totalBytes` with `keptBytes` of it
   * saved in its partial file.
   */
  NoSpace: { readonly id: string; readonly totalBytes: number; readonly keptBytes: number };
  /** Queues an interrupted or stopped download again. */
  Retried: { readonly id: string };
  /** The person may no longer keep it here: its copy is deleted, and it waits for access. */
  Expired: { readonly id: string };
  /** Downloads it again from the first byte: access came back, or the file changed. */
  Refreshed: { readonly id: string };
  /** Played to `positionMs` at `at` in `viewing`; queues the progress for the server. */
  Played: {
    readonly id: string;
    readonly positionMs: number;
    readonly durationMs: number;
    readonly at: number;
    readonly viewing: PendingViewing;
  };
  /** The server took (or refused for good) the pending progress of these files. */
  ProgressSent: { readonly sent: ReadonlyArray<PendingProgress> };
}>;

/** Constructors and matchers for `DownloadEvent`. */
export const DownloadEvent = Data.taggedEnum<DownloadEvent>();

const update = (
  store: DownloadStore,
  id: string,
  change: (download: DownloadRecord) => DownloadRecord,
): DownloadStore => ({
  downloads: store.downloads.map((download) => (download.id === id ? change(download) : download)),
  pendingProgress: store.pendingProgress,
});

/** What a download holds before its first byte: no copy, no transfer, no revision. */
const NOTHING_KEPT = {
  prepared: 0,
  receivedBytes: 0,
  totalBytes: null,
  revision: null,
  delivery: null,
  source: null,
  error: null,
} as const;

/** The store after `event`. */
export const reduce = (store: DownloadStore, event: DownloadEvent): DownloadStore =>
  DownloadEvent.$match(event, {
    Added: ({ download, at }) => {
      if (store.downloads.some((existing) => existing.id === download.id)) return store;

      const added: DownloadRecord = {
        ...download,
        ...NOTHING_KEPT,
        added: false,
        addedAt: at,
        phase: "queued",
        playback: null,
        positionMs: 0,
        hasFolder: false,
      };

      return { downloads: [...store.downloads, added], pendingProgress: store.pendingProgress };
    },
    Confirmed: ({ id }) =>
      update(store, id, (download) => Struct.assign(download, { added: true })),
    Described: ({ id, playback }) =>
      update(store, id, (download) => Struct.assign(download, { playback })),
    Removed: ({ id }) => ({
      downloads: store.downloads.filter((download) => download.id !== id),
      pendingProgress: store.pendingProgress,
    }),
    FoldersMade: ({ ids }) => ({
      downloads: store.downloads.map((download) =>
        ids.includes(download.id) ? Struct.assign(download, { hasFolder: true }) : download,
      ),
      pendingProgress: store.pendingProgress,
    }),
    Waiting: ({ id, wifi }) =>
      update(store, id, (download) =>
        download.phase === "ready" || download.phase === "expired"
          ? download
          : Struct.assign(download, {
              phase: wifi ? "waitingForWifi" : "queued",
              error: null,
            } as const),
      ),
    Preparing: ({ id, progress, estimatedBytes }) =>
      update(store, id, (download) =>
        Struct.assign(download, {
          phase: "preparing",
          prepared: progress,
          totalBytes: estimatedBytes,
          error: null,
        } as const),
      ),
    Delivering: ({ id, delivery, revision, source, receivedBytes }) =>
      update(store, id, (download) =>
        Struct.assign(download, {
          phase: "downloading",
          prepared: 1,
          receivedBytes,
          totalBytes: delivery.sizeBytes,
          revision,
          delivery,
          source,
          error: null,
        } as const),
      ),
    Received: ({ id, bytes }) =>
      update(store, id, (download) => Struct.assign(download, { receivedBytes: bytes })),
    Finished: ({ id }) =>
      update(store, id, (download) =>
        Struct.assign(download, {
          phase: "ready",
          receivedBytes: download.totalBytes ?? download.receivedBytes,
          error: null,
        } as const),
      ),
    Interrupted: ({ id, error }) =>
      update(store, id, (download) =>
        Struct.assign(download, { phase: "interrupted", error } as const),
      ),
    NoSpace: ({ id, totalBytes, keptBytes }) =>
      update(store, id, (download) =>
        Struct.assign(download, {
          phase: "noSpace",
          totalBytes,
          receivedBytes: keptBytes,
        } as const),
      ),
    Retried: ({ id }) =>
      update(store, id, (download) =>
        download.phase === "interrupted" || download.phase === "noSpace"
          ? Struct.assign(download, { phase: "queued", error: null } as const)
          : download,
      ),
    Expired: ({ id }) =>
      update(store, id, (download) =>
        Struct.assign(download, { ...NOTHING_KEPT, phase: "expired" } as const),
      ),
    Refreshed: ({ id }) =>
      update(store, id, (download) =>
        Struct.assign(download, { ...NOTHING_KEPT, phase: "queued" } as const),
      ),
    Played: ({ id, positionMs, durationMs, at, viewing }) => {
      const played = store.downloads.find((download) => download.id === id);

      if (played === undefined) return store;

      const pending: PendingProgress = {
        fileId: played.id,
        positionMs,
        durationMs,
        playedAt: at,
        viewing,
      };

      return {
        downloads: store.downloads.map((download) =>
          download.id === id ? Struct.assign(download, { positionMs }) : download,
        ),
        pendingProgress: [
          ...store.pendingProgress.filter(
            (entry) =>
              entry.fileId !== pending.fileId ||
              (entry.viewing !== undefined && entry.viewing.startedAt !== viewing.startedAt),
          ),
          pending,
        ],
      };
    },
    ProgressSent: ({ sent }) => ({
      downloads: store.downloads,
      pendingProgress: store.pendingProgress.filter(
        (entry) =>
          !sent.some(
            (done) =>
              done.fileId === entry.fileId &&
              done.viewing?.startedAt === entry.viewing?.startedAt &&
              done.playedAt >= entry.playedAt,
          ),
      ),
    }),
  });

/** The person's downloads, oldest first, as C19 lists them. */
export const downloadsOf = (store: DownloadStore): ReadonlyArray<DownloadRecord> =>
  sortedBy(store.downloads, (left, right) => left.addedAt - right.addedAt);

/** Download `id`, or none. */
export const downloadFor = (store: DownloadStore, id: string | null): DownloadRecord | undefined =>
  store.downloads.find((download) => download.id === id);

/**
 * The download of a movie (`episodeId` null) or an episode in any of its versions: a ready one,
 * else the latest added, or none. A card's menu shows it before it knows which version to get.
 */
export const downloadOfItem = (
  store: DownloadStore,
  titleId: DownloadRecord["titleId"],
  episodeId: DownloadRecord["episodeId"],
): DownloadRecord | undefined => {
  const versions = store.downloads.filter(
    (download) => download.titleId === titleId && download.episodeId === episodeId,
  );

  return (
    versions.find((download) => download.phase === "ready") ??
    sortedBy(versions, (left, right) => right.addedAt - left.addedAt)[0]
  );
};

/** The download of a movie (`episodeId` null) or an episode that is ready to play, or none. */
export const readyDownloadOf = (
  store: DownloadStore,
  titleId: DownloadRecord["titleId"],
  episodeId: DownloadRecord["episodeId"],
): DownloadRecord | undefined => {
  const download = downloadOfItem(store, titleId, episodeId);

  return download?.phase === "ready" ? download : undefined;
};

interface DownloadedSeason {
  readonly episodes: ReadonlyArray<PlayerEpisode>;
  readonly next: PlayerEpisode | null;
}

/** Ready episodes of the same show and season, with no autoplay across a missing episode. */
export const downloadedSeason = (
  store: DownloadStore,
  current: DownloadRecord,
): DownloadedSeason => {
  const playing = episodeOf(current);

  if (playing === null) return { episodes: [], next: null };

  const rows = new Map<PlayerEpisode["id"], PlayerEpisode>();

  for (const file of store.downloads) {
    const episode = file.playback?.episode;

    if (
      file.phase === "ready" &&
      file.titleId === current.titleId &&
      file.episodeId !== null &&
      episode?.seasonNumber === playing.seasonNumber &&
      !rows.has(file.episodeId)
    ) {
      rows.set(file.episodeId, { ...episode, id: file.episodeId, available: true });
    }
  }

  const episodes = sortedBy([...rows.values()], (a, b) => a.episodeNumber - b.episodeNumber);
  const next = episodes.find((row) => row.episodeNumber === playing.episodeNumber + 1) ?? null;

  return { episodes, next };
};

/** One entry of the core's list of what this device keeps, as the sync reads it. */
export type ListedDownload =
  | { readonly id: FileId; readonly state: "available"; readonly revision: string }
  | { readonly id: FileId; readonly state: "expired" }
  | { readonly id: FileId; readonly state: "gone" };

/** What the device does to follow the core's list. */
export interface SyncPlan {
  /** Downloads the person may no longer keep: their copies are deleted, and they show expired. */
  readonly expire: ReadonlyArray<FileId>;
  /** Downloads to fetch again: access came back, or the file has a new revision. */
  readonly refresh: ReadonlyArray<FileId>;
  /** Downloads whose file or library is gone: they are removed, and `remove` is called. */
  readonly drop: ReadonlyArray<FileId>;
  /** Downloads the core no longer lists for this device: they are removed. */
  readonly purge: ReadonlyArray<FileId>;
  /** Listed items this iPhone holds nothing of, neither row, folder, nor removal: `remove` frees them. */
  readonly forget: ReadonlyArray<FileId>;
}

/**
 * Whether this iPhone holds a folder or a removal of a download, from a listing of the person's
 * folder; null when the folder could not be listed, which proves nothing.
 */
export type Holdings = ((id: FileId) => boolean) | null;

/**
 * How the device follows `listed`, every page of the core's list. Only a download in `addedBefore`
 * (the ones the core had taken when the list was first read) is purged for being unlisted, so one
 * added while the pages were read is never mistaken for one the core dropped. A listed download
 * the store lacks is forgotten only when `holds` shows this iPhone keeps nothing of it.
 */
export const planSync = (
  store: DownloadStore,
  listed: ReadonlyArray<ListedDownload>,
  addedBefore: ReadonlySet<string>,
  holds: Holdings,
): SyncPlan => {
  const entries = new Map(listed.map((entry) => [entry.id, entry]));
  const expire: Array<FileId> = [];
  const refresh: Array<FileId> = [];
  const drop: Array<FileId> = [];
  const purge: Array<FileId> = [];

  for (const download of store.downloads) {
    const entry = entries.get(download.id);

    if (entry === undefined) {
      if (download.added && addedBefore.has(download.id)) purge.push(download.id);
    } else if (entry.state === "gone") {
      drop.push(download.id);
    } else if (entry.state === "expired") {
      if (download.phase !== "expired") expire.push(download.id);
    } else if (
      download.phase === "expired" ||
      (download.phase === "ready" && download.revision !== entry.revision)
    ) {
      refresh.push(download.id);
    }
  }

  const kept = new Set(store.downloads.map((download) => download.id));

  return {
    expire,
    refresh,
    drop,
    purge,
    forget:
      holds === null
        ? []
        : listed.flatMap((entry) => (kept.has(entry.id) || holds(entry.id) ? [] : [entry.id])),
  };
};

const bytesKept = (download: DownloadRecord): number =>
  download.phase === "ready" ? (download.totalBytes ?? 0) : download.receivedBytes;

/** What a list of downloads adds up to. */
export interface DownloadSummary {
  /** `3 Items`. */
  readonly items: string;
  /** `2.4 GB`. */
  readonly size: string;
  readonly bytes: number;
}

/** `3 Items` and `2.4 GB`, above C19's rows and beside H18's Storage Used. */
export const summaryOf = (downloads: ReadonlyArray<DownloadRecord>): DownloadSummary => {
  const bytes = downloads.reduce((total, download) => total + bytesKept(download), 0);

  return {
    items: `${downloads.length} ${downloads.length === 1 ? "Item" : "Items"}`,
    size: formatBytes(bytes),
    bytes,
  };
};

/** How far the transfer is, from 0 to 1; null before the size is known. */
export const transferFraction = (download: DownloadRecord): number | null =>
  download.totalBytes === null || download.totalBytes <= 0 || download.delivery === null
    ? null
    : Math.min(1, download.receivedBytes / download.totalBytes);

const STATUSES: Readonly<Record<DownloadPhase, (download: DownloadRecord) => string>> = {
  ready: () => "Ready to Play",
  downloading: (download) => `Downloading · ${formatPercent(transferFraction(download) ?? 0)}`,
  preparing: (download) =>
    download.prepared > 0 ? `Preparing · ${formatPercent(download.prepared)}` : "Preparing",
  queued: () => "Queued",
  waitingForWifi: () => "Waiting for Wi-Fi",
  interrupted: () => "Download interrupted",
  noSpace: () => "Not enough space",
  expired: () => "Expired",
};

/** `Ready to Play`, `Downloading · 64%`, `Waiting for Wi-Fi`, and the other states. */
export const statusOf = (download: DownloadRecord): string => STATUSES[download.phase](download);

const episodeOf = (download: DownloadRecord): KeptPlayback["episode"] =>
  download.playback?.episode ?? null;

/** The episode's name, else the movie's or show's. */
export const nameOf = (download: DownloadRecord): string =>
  episodeOf(download)?.name ?? download.titleName;

/** The artwork path of a download's picture: the episode's still, else the title's. */
export const pictureOf = (download: DownloadRecord): string | null =>
  episodeOf(download)?.still ?? download.artwork;

/** A row's heading: the movie's name, or `3. Who Is Alive?` for an episode. */
export const headingOf = (download: DownloadRecord): string => {
  const episode = episodeOf(download);

  return episode === null ? download.titleName : `${episode.episodeNumber}. ${episode.name}`;
};

/** A row's second line: the status, after the show's name for an episode. */
export const lineOf = (download: DownloadRecord): string =>
  episodeOf(download) === null
    ? statusOf(download)
    : `${download.titleName} · ${statusOf(download)}`;

/** `Season 2, Episode 3 · 53m` for an episode, the runtime for a movie (H17). */
export const factsOf = (download: DownloadRecord): string => {
  const episode = episodeOf(download);
  const runtimeMs = episode === null ? download.runtimeMs : episode.runtimeMs;

  return [
    episode === null ? null : `Season ${episode.seasonNumber}, Episode ${episode.episodeNumber}`,
    runtimeMs === null ? null : formatRuntime(runtimeMs),
  ]
    .filter((part) => part !== null)
    .join(" · ");
};

/** `Downloaded · 720p · 842 MB`, under Play Download (H17). */
export const keptLine = (download: DownloadRecord): string =>
  [
    "Downloaded",
    download.delivery === null ? null : `${download.delivery.height}p`,
    formatBytes(bytesKept(download)),
  ]
    .filter((part) => part !== null)
    .join(" · ");

/** The network as a transfer sees it. */
export interface NetworkNow {
  readonly connected: boolean;
  readonly wifi: boolean;
}

/** Whether a transfer may run now under Wi-Fi Only. */
export const mayTransfer = (network: NetworkNow, wifiOnly: boolean): boolean =>
  network.connected && (network.wifi || !wifiOnly);

/**
 * The next download to work on: the oldest queued or waiting one not already `running`; null when
 * none is.
 */
export const nextToRun = (
  store: DownloadStore,
  running: ReadonlySet<string> = new Set(),
): DownloadRecord | null =>
  sortedBy(
    store.downloads.filter(
      (download) =>
        (download.phase === "queued" || download.phase === "waitingForWifi") &&
        !running.has(download.id),
    ),
    (left, right) => left.addedAt - right.addedAt,
  )[0] ?? null;

/** The free space every download leaves on the phone. */
export const SPACE_RESERVE_BYTES = 500_000_000;

/**
 * The most of a video one request asks for while the app is in front, which is the most a stop
 * then loses: each piece joins the partial file as it lands.
 */
export const PIECE_BYTES = 32 * 1024 ** 2;

/**
 * The free space it takes to finish a download of `sizeBytes` with `kept` of it saved, in pieces.
 * A piece takes its own space while it is copied onto the partial file, so beside what is left
 * the disk holds one piece more; a first piece that is the whole file is renamed into place.
 */
export const piecesNeed = (kept: number, sizeBytes: number): number => {
  const left = sizeBytes - kept;

  return kept === 0 && left <= PIECE_BYTES ? left : left + Math.min(PIECE_BYTES, left);
};

/**
 * The free space it takes to finish a download of `sizeBytes` with `kept` of it saved by asking
 * for the rest in one request: the rest is copied onto the partial file while it still takes its
 * own space, so twice what is left.
 */
const restNeed = (kept: number, sizeBytes: number): number => 2 * (sizeBytes - kept);

/** How a transfer asks for the rest of a video. */
export type Plan = Data.TaggedEnum<{
  /** Up to `PIECE_BYTES` per request, each joined as it lands. */
  Pieces: {};
  /** The rest in one request, copied onto the saved bytes once it lands. */
  Rest: {};
  /** The whole file in one request, renamed into place; any saved bytes are given up first. */
  Whole: {};
  /** No way fits the free space. */
  Short: {};
}>;

/** Constructors and matchers for `Plan`. */
export const Plan = Data.taggedEnum<Plan>();

/**
 * Where the app is for its downloads: in `front`; `inactive`, still running but covered, as by
 * Control Center, a banner, or on its way to the background; or in the `background`.
 */
export type Presence = "front" | "inactive" | "background";

/**
 * How a download of `sizeBytes` with `kept` saved goes on with `freeBytes` free, while the app is
 * where `presence` says. In front, in pieces. Once the app is covered, as one request iOS goes on
 * with on its own, as far as that loses nothing saved: the whole file renamed into place when
 * nothing is saved, the rest beside its copy when twice what is left fits; otherwise as it was.
 * In the background also wherever downloading the whole file from the start would fit: the whole
 * file, giving up the saved bytes, as main downloads it.
 */
export const planOf = (
  kept: number,
  sizeBytes: number,
  freeBytes: number,
  presence: Presence,
): Plan => {
  const fits = (bytes: number, free: number = freeBytes): boolean =>
    spaceShortfall(bytes, free) === 0;

  const lossless = (): Plan | null => {
    if (kept === 0) return fits(sizeBytes) ? Plan.Whole() : null;

    return fits(restNeed(kept, sizeBytes)) ? Plan.Rest() : null;
  };

  if (presence === "front") return fits(piecesNeed(kept, sizeBytes)) ? Plan.Pieces() : Plan.Short();

  if (presence === "inactive") return lossless() ?? Plan.Pieces();

  return lossless() ?? (fits(sizeBytes, freeBytes + kept) ? Plan.Whole() : Plan.Short());
};

/**
 * The free space to make before Retry, which runs in front, goes on with `download`: what its
 * pieces need beside the bytes it saved; 0 when they fit.
 */
export const spaceToFree = (download: DownloadRecord, freeBytes: number): number =>
  spaceShortfall(piecesNeed(download.receivedBytes, download.totalBytes ?? 0), freeBytes);

/** Bytes to free before `neededBytes` more fit beside `freeBytes`, keeping the reserve; 0 when they fit. */
export const spaceShortfall = (neededBytes: number, freeBytes: number): number =>
  Math.max(0, neededBytes + SPACE_RESERVE_BYTES - freeBytes);
