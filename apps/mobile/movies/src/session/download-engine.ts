import { PlaybackSessionId } from "@lar-media/contracts/ids";
import type { PrepareDownloadResponse } from "@lar-media/contracts/media-playback";
import type { StartedPlayback } from "@lar-media/contracts/models/playback";
import { EpochMillis } from "@lar-media/contracts/units";
import { Downloads } from "@lar-media/sdk/effect";
import type { DownloadSettings } from "@lar-media/mobile-core/download-settings";
import { measureClockOffset } from "@lar-media/sdk/promise";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Effect, Option, Predicate, Result } from "effect";

import { artworkUrl } from "@lar-media/movies-core/artwork";
import { byteCount } from "@/lib/downloads/disk";
import type { DownloadDisk, Transfer } from "@/lib/downloads/disk";
import {
  ARTWORK_FILE,
  itemFolder,
  itemPath,
  partialFile,
  pieceFile,
  subtitleFile,
  videoFile,
} from "@/lib/downloads/files";
import {
  DOWNLOAD_STOPPED,
  DownloadStep,
  SERVER_UNAVAILABLE,
  afterDownloadFailure,
  failureLine,
} from "@/lib/downloads/failures";
import {
  DownloadEvent,
  EMPTY_STORE,
  holdsNoCopy,
  keptPlaybackOf,
  mayTransfer,
  nextToRun,
  PIECE_BYTES,
  pictureOf,
  Plan,
  planOf,
  planSync,
  reduce,
} from "@/lib/downloads/model";
import type {
  Delivery,
  DownloadRecord,
  DownloadStore,
  FileId,
  KeptPlayback,
  ListedDownload,
  NetworkNow,
  NewDownload,
  Presence,
  PendingProgress,
  PendingViewing,
  SyncPlan,
} from "@/lib/downloads/model";
import {
  Launch,
  PieceFit,
  clearMedia,
  clearRemoval,
  endRemoval,
  fitOf,
  holdingsOf,
  keepRecord,
  keepRecords,
  keptBytes,
  markSignedOut,
  readIndex,
  recordRemoval,
  saveIndex,
  setAsideIndex,
} from "@/lib/downloads/storage";
import type { Piece, Removal, Served } from "@/lib/downloads/storage";
import { coreQueue } from "@/lib/downloads/core-queue";
import { IOS_CAPABILITIES } from "@lar-media/movies-core/player/capabilities";

type DownloadReady = Extract<PrepareDownloadResponse, { readonly _tag: "Ready" }>;

type Fetched = Awaited<ReturnType<PlatformSdk["core"]["downloads"]["fetch"]>>;

/** A `download` ticket for the current revision of a file, from `core.downloads.fetch`. */
type Ticket = Extract<Fetched, { readonly state: "available" }>;

type ListPage = Awaited<ReturnType<PlatformSdk["core"]["downloads"]["list"]>>;

type ListRow = ListPage["page"][number];

/**
 * Whether the downloads index on this iPhone holds the latest changes: `saved`; `failed` after a
 * save that did not reach the disk, such as on a full disk; or `unread` while the index cannot be
 * read, when nothing is saved over it. A crash loses what changed since the last save.
 */
type SaveState = "saved" | "failed" | "unread";

/** Everything the screens read. */
export interface DownloadsSnapshot {
  readonly store: DownloadStore;
  readonly settings: DownloadSettings;
  readonly network: NetworkNow;
  readonly save: SaveState;
  /**
   * Whether the core refused for good, in this run, to stop counting a download removed here. It
   * is asked again at the next launch, or when the same download is added again.
   */
  readonly removalRefused: boolean;
}

/** Where an engine keeps its files and which server it downloads from. */
export interface EngineOptions {
  /** The person's folder, `downloads/<server>/<person>` under the documents folder. */
  readonly disk: DownloadDisk;
  readonly mediaUrl: string;
  readonly settings: DownloadSettings;
}

/** The platform calls an engine makes: the core's list of downloads and clock, and playback. */
export interface EnginePlatform {
  readonly core: {
    readonly downloads: Pick<PlatformSdk["core"]["downloads"], "list" | "add" | "remove" | "fetch">;
    readonly server: Pick<PlatformSdk["core"]["server"], "time">;
  };
  readonly movies: {
    readonly play: Pick<PlatformSdk["movies"]["play"], "start" | "reportOffline">;
  };
}

/** Rows asked for per page of `core.downloads.list`, the most it answers. */
const LIST_PAGE_SIZE = 200;

const PREPARE_EVERY_MS = 3_000;

const BUSY_RETRY_MS = 10_000;

const STALL_AFTER_MS = 20_000;

const STALL_CHECK_MS = 5_000;

const HEALTH_TIMEOUT_MS = 5_000;

/** How long the media service has to answer a transfer's `HEAD` with its ETag and length. */
const PROBE_TIMEOUT_MS = 10_000;

/**
 * The kept bytes a transfer's first request asks for again, to check them against the partial
 * file before joining more to it.
 */
const OVERLAP_BYTES = 64 * 1024;

/** The most of a piece appended to the partial file in one turn of the event loop. */
const APPEND_BYTES = 8 * 1024 ** 2;

const SAVE_FAILED = "This iPhone couldn't save the download.";

/**
 * A request asked as the app leaves the front goes out at once; a ticket with less than this left
 * might expire on its way to the server.
 */
const REQUEST_MARGIN_MS = 5_000;

/** A ticket closer than this to expiring is replaced before the media service is asked. */
const TICKET_MARGIN_MS = 60_000;

const MAX_RUNS = 2;

const MAX_RESTARTS = 3;

const SAVE_EVERY_MS = 2_000;

/**
 * How long after a save that failed, such as on a full disk, or a read of the index that failed,
 * the engine tries again.
 */
const SAVE_RETRY_MS = 30_000;

const SHOW_EVERY_MS = 500;

/**
 * How long after the core could not be reached for a removal the engine tells it again, while the
 * app is in front. The delay doubles after each try, from the first up to the last.
 */
const TELL_RETRY_MS = { first: 5_000, last: 60_000 } as const;

/** How long a sign-out waits for the core to acknowledge the person's removals. */
const SIGN_OUT_WAIT_MS = 5_000;

/**
 * The core's answers that refuse a removal for good. Asking again changes nothing until the app or
 * the server changes. Any other failure may pass: `TransportError`, `RateLimited`, or `Internal`,
 * which the core answers when it fails while running the call.
 */
const REFUSALS = [
  "Forbidden",
  "NotFound",
  "InvalidArgs",
  "Conflict",
  "Expired",
  "ProtocolError",
] as const;

const refusedForGood = (cause: unknown): boolean =>
  REFUSALS.some((tag) => Predicate.isTagged(cause, tag));

/**
 * Downloads whose own copy is checked per turn of the event loop after a launch, so the first
 * launch after updating, which writes one per download, shows the screen first.
 */
const COPIES_PER_TURN = 50;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** `run`'s result, or what it rejected with: the core's commands reject with tagged failures. */
const attempt = async <A>(run: () => Promise<A>): Promise<Result.Result<A, unknown>> => {
  try {
    return Result.succeed(await run());
  } catch (cause) {
    return Result.fail(cause);
  }
};

const itemOf = (id: FileId) => ({ kind: "file", id }) as const;

const listedOf = ({ item, ...row }: ListRow): ReadonlyArray<ListedDownload> => {
  if (item.kind !== "file") return [];

  if (row.state === "available") {
    return [{ id: item.id, state: "available", revision: row.revision }];
  }

  return [
    row.state === "expired" ? { id: item.id, state: "expired" } : { id: item.id, state: "gone" },
  ];
};

/**
 * The media service's view of a download with `ticket`: its playback API reads only the ticket and
 * the server's address, and takes the file and episode `movies.play.start` described.
 */
const startedOf = (
  download: DownloadRecord,
  playback: KeptPlayback,
  ticket: Ticket,
  mediaUrl: string,
): StartedPlayback => ({
  sessionId: PlaybackSessionId.make(`download-${download.id}`),
  titleId: playback.file.titleId,
  episodeId: playback.file.episodeId,
  episode: playback.episode,
  file: playback.file,
  token: ticket.ticket,
  tokenExpiresAt: EpochMillis.make(ticket.expiresAt),
  mediaBaseUrl: mediaUrl,
  resumePositionMs: playback.resumePositionMs,
});

/** Asks the media service to make a download ready (`POST /api/downloads/prepare`). */
const prepareDownload = async (
  started: StartedPlayback,
  quality: Ticket["quality"],
): Promise<Result.Result<PrepareDownloadResponse, unknown>> => {
  try {
    return await Effect.runPromise(
      Effect.result(Downloads.prepare(started, IOS_CAPABILITIES, quality, Option.none())),
    );
  } catch (cause) {
    return Result.fail(cause);
  }
};

/** One request in flight for a piece of a video. */
interface Flight extends Piece {
  readonly task: Transfer;
  /** Resolves with whether the piece landed whole at `path`. */
  readonly landed: Promise<boolean>;
}

/** Where a transfer's requests go, with the ticket in its URL valid until `expiresAt`. */
interface Lease {
  readonly url: string;
  readonly expiresAt: number;
  readonly served: Served;
}

/**
 * How a transfer ended: `foreign` when bytes did not fit what was kept, and were dropped;
 * `settled` when preparing it already left the download as it should be, such as expired.
 */
type Outcome = "done" | "stopped" | "failed" | "unsaved" | "foreign" | "settled";

interface Active {
  readonly id: string;
  /** The requests in flight, in the order their bytes join the partial file. */
  readonly flights: Array<Flight>;
  /** The first bytes of the video the partial file holds. */
  kept: number;
  /** The end of everything this transfer asked for, landed or in flight; 0 before its first. */
  asked: number;
  /** Moves on each time the saved bytes are given up; a join that started under another one stops. */
  generation: number;
  /**
   * Whether the space for the rest in pieces was checked in front. Their need only shrinks as they
   * join, so it is checked once, when pieces start in front.
   */
  piecesFit: boolean;
  /** Where the transfer asks, once it is delivering. */
  lease: Lease | null;
  cancelled: boolean;
  /** Paused for the network, or for a server that stopped answering. */
  pausing: boolean;
}

interface Preparation {
  /** The ticket to ask with; null fetches one. */
  readonly ticket: Ticket | null;
  readonly restarts: number;
}

const deliveryOf = (ready: DownloadReady, kept: ReadonlySet<string>): Delivery => ({
  sizeBytes: ready.sizeBytes,
  container: ready.container === "mov" ? "mov" : "mp4",
  durationMs: Math.round(ready.durationSeconds * 1000),
  videoCodec: ready.video.codec,
  width: ready.video.width,
  height: ready.video.height,
  audio: ready.audio ?? null,
  subtitles: ready.subtitles.flatMap((subtitle) =>
    kept.has(subtitle.id)
      ? [
          {
            id: subtitle.id,
            language: subtitle.language ?? null,
            title: subtitle.title ?? null,
            forced: subtitle.forced,
            default: subtitle.default,
            hearingImpaired: subtitle.hearingImpaired,
          },
        ]
      : [],
  ),
});

/** The bytes in `download`'s partial file on `disk`; 0 before its transfer starts. */
const partialBytes = (disk: DownloadDisk, download: DownloadRecord): number =>
  download.delivery === null
    ? 0
    : (Result.getOrNull(
        disk.size(itemPath(download.id, partialFile(download.delivery.container))),
      ) ?? 0);

/**
 * `store` with each transfer a quit or a crash stopped waiting to run again, showing the bytes its
 * partial file on `disk` kept, from which it goes on.
 */
const requeued = (store: DownloadStore, disk: DownloadDisk): DownloadStore =>
  store.downloads.reduce(
    (settling, download) =>
      download.phase === "preparing" || download.phase === "downloading"
        ? [
            DownloadEvent.Waiting({ id: download.id, wifi: false }),
            DownloadEvent.Received({ id: download.id, bytes: partialBytes(disk, download) }),
          ].reduce(reduce, settling)
        : settling,
    store,
  );

const yieldTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const cancelFlights = (active: Active): void => {
  for (const flight of active.flights.splice(0)) flight.task.cancel();
};

/**
 * Keeps and downloads one person's downloads on one server, following the core's list of what
 * this device keeps (ADR 0019). Create it, then `dispose` it.
 */
export class DownloadEngine {
  readonly #platform: EnginePlatform;
  readonly #coreCalls = coreQueue();
  readonly #options: EngineOptions;
  readonly #listeners = new Set<() => void>();
  #snapshot: DownloadsSnapshot;
  readonly #active = new Map<string, Active>();
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #showTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #artwork = new Map<string, string | null>();
  /**
   * Downloads the core's list may drop: those it has listed, and those added in an earlier run.
   * One added in this run but not listed yet is never purged for being missing.
   */
  readonly #settled: Set<string>;
  #list: ReturnType<PlatformSdk["core"]["downloads"]["list"]["watch"]> | null = null;
  #unfollowList: (() => void) | null = null;
  #syncing = false;
  #syncNext: ListPage | null = null;
  #sending = false;
  /** Whether `start` was called, which means the core confirmed the person signed in here. */
  #confirmed = false;
  #started = false;
  #disposed = false;
  /** The removals recorded on disk that the core has not acknowledged yet, by their folder. */
  readonly #removals = new Map<string, Removal>();
  /** The removals being told to the core now, by their folder. */
  readonly #telling = new Map<string, Promise<Result.Result<void, unknown>>>();
  /** The removals the core refused for good in this run, by their folder, which it is not asked again. */
  readonly #refused = new Set<string>();
  /** Tells the core again about the removals it could not be reached for. */
  #tellTimer: ReturnType<typeof setTimeout> | undefined;
  #tellDelay: number = TELL_RETRY_MS.first;
  /** Whether the app is in front; removals are told again on a timer only then. */
  #presence: Presence = "front";
  /** The last time `#now` gave, the latest download added or removal recorded. */
  #clock = 0;
  /** Whether an index that did not read whole still sits where a save would overwrite it. */
  #unreadableInPlace = false;
  /**
   * While the index cannot be read: the changes made since launch, applied again over the index
   * once it reads. Null once it has read.
   */
  #held: Array<DownloadEvent> | null = null;
  #readTimer: ReturnType<typeof setTimeout> | undefined;
  #startWhenRead = false;
  #copiesLeft: ReadonlyArray<FileId> = [];
  #copyTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Reads the person's downloads index and folder. The downloads the index lacks come back from
   * their own copies, and a removal recorded before a crash goes on: its files are deleted now, and
   * the core is told once the engine starts. Nothing else is ever deleted for being missing from
   * the index. A read that fails decides nothing: what could be read shows and plays, nothing is
   * saved, deleted, or sent, and the read is tried again.
   */
  constructor(platform: EnginePlatform, options: EngineOptions) {
    this.#platform = platform;
    this.#options = options;
    this.#settled = new Set();

    this.#snapshot = {
      store: EMPTY_STORE,
      settings: options.settings,
      network: { connected: false, wifi: false },
      save: "saved",
      removalRefused: false,
    };

    this.#load(readIndex(options.disk));
  }

  #load(launch: Launch): void {
    Launch.$match(launch, {
      Held: ({ shown, signOuts }) => {
        this.#held ??= [];
        this.#seeClock(shown, [], signOuts);
        this.#snapshot = {
          ...this.#snapshot,
          store: this.#held.reduce(reduce, requeued(shown, this.#options.disk)),
          save: "unread",
        };

        if (!this.#disposed) {
          clearTimeout(this.#readTimer);
          this.#readTimer = setTimeout(
            () => this.#load(readIndex(this.#options.disk)),
            SAVE_RETRY_MS,
          );
        }

        this.#notify();
      },
      Loaded: ({ store, removals, signOuts, leftovers, misplaced, changed }) => {
        const changes = this.#held ?? [];

        this.#held = null;
        this.#seeClock(store, removals, signOuts);
        clearTimeout(this.#readTimer);
        this.#unreadableInPlace = misplaced;
        this.#settled.clear();

        for (const download of store.downloads) {
          if (download.added) this.#settled.add(download.id);
        }

        const known = changes.reduce(reduce, requeued(store, this.#options.disk));

        this.#snapshot = { ...this.#snapshot, store: known, save: "saved" };

        for (const removal of removals) {
          clearRemoval(this.#options.disk, removal);

          // A download of the same file that the core already counts, added after this removal,
          // came from another build of the app, which told the core itself. Telling the core of
          // the removal now would take that download's count away, and the next sync its files.
          const outlived = known.downloads.some(
            (download) =>
              download.id === removal.id && download.added && download.addedAt > removal.stamp,
          );

          if (outlived) endRemoval(this.#options.disk, removal);
          else this.#removals.set(removal.folder, removal);
        }

        for (const leftover of leftovers) this.#options.disk.remove(leftover);

        this.#copiesLeft = known.downloads.map((download) => download.id);
        clearTimeout(this.#copyTimer);

        if (!this.#disposed) this.#copyTimer = setTimeout(() => this.#keepCopies(), 0);

        if (misplaced || changed || changes.length > 0) this.#save();
        this.#notify();

        if (this.#startWhenRead) this.start();
        else this.#tellAll();
      },
    });
  }

  /** The current state; a new object after every change. */
  readonly getSnapshot = (): DownloadsSnapshot => this.#snapshot;

  /** Calls `listener` after every change; returns the function that stops it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * Starts working, once the person is confirmed signed in here: follows the core's list, runs the
   * first download in line, and sends any progress waiting for the server. Until then the engine
   * only shows what is kept.
   */
  start(): void {
    if (this.#started || this.#disposed) return;
    this.#confirmed = true;
    this.#tellAll();

    if (this.#held !== null) {
      this.#startWhenRead = true;

      return;
    }

    this.#started = true;
    this.#followList();
    this.#pump();
    void this.sendProgress();
  }

  /** Stops every transfer for good, keeping what was saved; the engine does nothing after. */
  dispose(): void {
    this.#disposed = true;
    this.#unfollowList?.();
    clearTimeout(this.#showTimer);
    clearTimeout(this.#readTimer);
    clearTimeout(this.#copyTimer);
    clearTimeout(this.#tellTimer);
    this.#save();
    keepRecords(this.#options.disk, this.#rows(this.#copiesLeft));
    this.#copiesLeft = [];

    for (const active of this.#active.values()) cancelFlights(active);
  }

  /**
   * Queues a download; one already kept for the same file stays as it is. Its folder, with its own
   * copy of its row, is made once the index holding it is saved.
   */
  add(download: NewDownload): void {
    const fresh = this.#find(download.id) === undefined;

    this.#dispatch(DownloadEvent.Added({ download, at: this.#now() }));

    if (fresh && this.#snapshot.save === "saved") this.#keepRecord(download.id);
    this.#pump();
  }

  /** Queues an interrupted or stopped download again (Retry Download). */
  retry(id: string): void {
    this.#dispatch(DownloadEvent.Retried({ id }));
    this.#pump();
  }

  /**
   * Cancels a download or removes a kept one (Remove, Cancel Download): records the removal, then
   * deletes its files and tells the core. A core out of reach is told again at the next launch,
   * sync, reconnection, or answer to another call, and on a timer while the app is in front; one
   * that refuses for good is asked again at the next launch. A download whose removal cannot be
   * recorded stays.
   */
  async remove(id: string): Promise<void> {
    const download = this.#find(id);

    if (download !== undefined) this.#remove(download.id);

    await Promise.resolve();
  }

  /** Removes every download (Remove All Downloads). */
  async removeAll(): Promise<void> {
    await Promise.all(this.#snapshot.store.downloads.map((download) => this.remove(download.id)));
  }

  /**
   * Removes every download of a person signing out of this iPhone. It records the sign-out first,
   * so a launch after a kill finishes the removals, then removes each download the way Remove does.
   * Once the person is confirmed signed in and the phone has a network, it waits up to
   * `SIGN_OUT_WAIT_MS` for the core to acknowledge them, since the core takes a removal only from
   * the person's session; otherwise the core is told nothing, and hears of them the next time the
   * person signs in here.
   */
  async signOut(): Promise<void> {
    if (this.#disposed) return;

    const tell = this.#confirmed && this.#snapshot.network.connected;

    markSignedOut(this.#options.disk, this.#now());

    for (const download of this.#snapshot.store.downloads) this.#remove(download.id, tell);

    if (!tell) return;

    let timer: ReturnType<typeof setTimeout> | undefined;

    await Promise.race([
      Promise.all([...this.#removals.values()].map((removal) => this.#tell(removal))),
      new Promise((resolve) => {
        timer = setTimeout(resolve, SIGN_OUT_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Records where a download was played to in `viewing`, and sends it on to the server. */
  played(id: string, positionMs: number, durationMs: number, viewing: PendingViewing): void {
    this.#dispatch(
      DownloadEvent.Played({
        id,
        positionMs: Math.max(0, Math.round(positionMs)),
        durationMs: Math.max(0, Math.round(durationMs)),
        at: Date.now(),
        viewing,
      }),
    );
    void this.sendProgress();
  }

  /** Applies new settings: a transfer pauses when Wi-Fi Only now forbids it. */
  setSettings(settings: DownloadSettings): void {
    this.#snapshot = { ...this.#snapshot, settings };
    this.#notify();
    this.#reconsider();
  }

  /** Applies a network change: transfers pause off Wi-Fi under Wi-Fi Only, and resume on it. */
  setNetwork(network: NetworkNow): void {
    this.#snapshot = { ...this.#snapshot, network };
    this.#notify();
    this.#reconsider();

    if (!network.connected) return;
    this.#tellAll();
    void this.sendProgress();
    const listed = this.#list?.getSnapshot();

    if (listed?.status === "error") listed.retry();
  }

  /**
   * Applies the app moving to the front, being covered, or going to the background. The core is
   * told again about the removals it could not be reached for on a timer only while the app is in
   * front, and at once when it comes back. As the app is covered, and again as it goes to the
   * background, each transfer asks at once, while the app still runs, for what `planOf` decides
   * (`#askRest`), so iOS goes on with it while the app is suspended. Back in front, nothing
   * changes: a request already asked goes on, and pieces go on as pieces.
   */
  setPresence(presence: Presence): void {
    this.#presence = presence;
    clearTimeout(this.#tellTimer);
    this.#tellTimer = undefined;

    if (presence !== "front") {
      for (const active of this.#active.values()) this.#askRest(active);

      return;
    }

    this.#tellDelay = TELL_RETRY_MS.first;
    this.#tellAll();
  }

  /** The kept video of `download`, or null before it is ready. */
  videoUri(download: DownloadRecord): string | null {
    if (download.phase !== "ready" || download.delivery === null) return null;

    return this.#options.disk.uri(itemPath(download.id, videoFile(download.delivery.container)));
  }

  /** The kept WebVTT file of a subtitle track. */
  subtitleUri(download: DownloadRecord, trackId: string): string {
    return this.#options.disk.uri(itemPath(download.id, subtitleFile(trackId)));
  }

  /** The kept picture of `download`, or null when there is none yet. */
  artworkUri(download: DownloadRecord): string | null {
    const known = this.#artwork.get(download.id);

    if (known !== undefined) return known;
    const path = itemPath(download.id, ARTWORK_FILE);
    const uri = this.#options.disk.exists(path) ? this.#options.disk.uri(path) : null;

    this.#artwork.set(download.id, uri);

    return uri;
  }

  /**
   * Sends the progress played offline with `movies.play.reportOffline` while the phone has a
   * network; what the server took or refused for good leaves the queue. Progress recorded while it
   * sends goes out after.
   */
  async sendProgress(): Promise<void> {
    if (!this.#started || this.#sending || this.#snapshot.store.pendingProgress.length === 0)
      return;

    if (!this.#snapshot.network.connected) return;
    this.#sending = true;

    const again = await this.#sendRound().finally(() => {
      this.#sending = false;
    });

    if (again) await this.sendProgress();
  }

  /**
   * Measures how far the server's clock runs ahead of this phone's (`measureClockOffset`), then
   * sends the progress waiting with it, so the times the server saves don't depend on how long a
   * call waits in the Convex client to be delivered. Without an offset it sends nothing, and the
   * progress waits for the next send.
   *
   * @returns Whether progress recorded during the round waits to be sent.
   */
  async #sendRound(): Promise<boolean> {
    const offset = await this.#call(() =>
      measureClockOffset(async () => (await this.#platform.core.server.time({})).serverTime),
    );

    if (Result.isFailure(offset)) return false;
    const pending = this.#snapshot.store.pendingProgress;
    const sent = await this.#sendFrom(pending, offset.success, []);

    if (sent.length > 0) this.#dispatch(DownloadEvent.ProgressSent({ sent }));

    return this.#snapshot.store.pendingProgress.some((entry) => !pending.includes(entry));
  }

  async #sendFrom(
    pending: ReadonlyArray<PendingProgress>,
    clockOffsetMs: number,
    sent: ReadonlyArray<PendingProgress>,
  ): Promise<ReadonlyArray<PendingProgress>> {
    const [entry, ...rest] = pending;

    if (entry === undefined) return sent;

    const result = await this.#call(() => {
      const report = {
        fileId: entry.fileId,
        positionMs: entry.positionMs,
        durationMs: entry.durationMs,
        playedAt: entry.playedAt,
        clockOffsetMs,
      };

      return this.#platform.movies.play.reportOffline(
        entry.viewing === undefined ? report : { ...report, viewing: entry.viewing },
      );
    });

    if (Result.isFailure(result) && Predicate.isTagged(result.failure, "TransportError"))
      return sent;

    const taken =
      Result.isSuccess(result) ||
      Predicate.isTagged(result.failure, "NotFound") ||
      Predicate.isTagged(result.failure, "Forbidden") ||
      Predicate.isTagged(result.failure, "InvalidArgs");

    return this.#sendFrom(rest, clockOffsetMs, taken ? [...sent, entry] : sent);
  }

  /**
   * Follows the first page of the core's list, which Convex sends again whenever what it decides
   * changes, such as a revoked grant; every change reads the whole list and follows it.
   */
  #followList(): void {
    const list = this.#platform.core.downloads.list.watch({
      paginationOpts: { numItems: LIST_PAGE_SIZE, cursor: null },
    });

    this.#list = list;
    this.#unfollowList = list.subscribe(() => {
      const state = list.getSnapshot();

      if (state.status === "success") void this.#sync(state.data);
    });
  }

  /** Follows `first` and the pages after it; a list that changes meanwhile is followed after. */
  async #sync(first: ListPage): Promise<void> {
    if (this.#syncing) {
      this.#syncNext = first;

      return;
    }

    this.#syncing = true;

    try {
      await this.#syncFrom(first);
    } finally {
      this.#syncing = false;
    }

    const next = this.#syncNext;

    this.#syncNext = null;

    if (next !== null && !this.#disposed) await this.#sync(next);
  }

  /** Reads every page after `first`, then follows the whole list; a page that fails changes nothing. */
  async #syncFrom(first: ListPage): Promise<void> {
    const settled = new Set(this.#settled);
    const rows = await this.#rowsAfter(first, first.page);

    if (rows === null || this.#disposed) return;

    const listed = rows.flatMap(listedOf);

    for (const entry of listed) this.#settled.add(entry.id);
    this.#follow(planSync(this.#snapshot.store, listed, settled, holdingsOf(this.#options.disk)));
    this.#answered();
  }

  /** `rows` and the rows of every page after `page`, read in order; null when a page fails. */
  async #rowsAfter(
    page: ListPage,
    rows: ReadonlyArray<ListRow>,
  ): Promise<ReadonlyArray<ListRow> | null> {
    if (page.isDone) return rows;

    const cursor = page.continueCursor;

    const read = await this.#call(() =>
      this.#platform.core.downloads.list({
        paginationOpts: { numItems: LIST_PAGE_SIZE, cursor },
      }),
    );

    if (Result.isFailure(read) || this.#disposed) return null;

    return this.#rowsAfter(read.success, [...rows, ...read.success.page]);
  }

  #follow(plan: SyncPlan): void {
    for (const id of plan.expire) this.#expire(id);

    for (const id of plan.refresh) {
      this.#dispatch(DownloadEvent.Refreshed({ id }));
      this.#empty(id);
    }

    for (const id of [...plan.drop, ...plan.purge]) this.#remove(id);

    for (const id of plan.forget) void this.#forget(id);

    this.#pump();
  }

  /** The person may no longer keep `id` here: it shows as expired, and its files go. */
  #expire(id: string): void {
    this.#stop(id);
    this.#dispatch(DownloadEvent.Expired({ id }));
    this.#empty(id);
  }

  /**
   * Removes download `id`: records the removal on disk first, then stops it, forgets its row,
   * deletes its files, and tells the core unless `tell` is false. A removal that cannot be recorded
   * leaves it as it is.
   */
  #remove(id: FileId, tell = true): void {
    if (this.#disposed) return;

    const recorded = recordRemoval(this.#options.disk, id, this.#now());

    if (Result.isFailure(recorded)) return;

    const removal = recorded.success;

    this.#stop(id);
    this.#artwork.delete(id);
    this.#settled.delete(id);
    this.#dispatch(DownloadEvent.Removed({ id }));
    clearRemoval(this.#options.disk, removal);
    this.#removals.set(removal.folder, removal);

    if (tell) void this.#tell(removal);
    this.#pump();
  }

  /**
   * A time on the engine's clock, in milliseconds since the epoch, after every download added and
   * every removal recorded that the engine knows of. A download added after a removal is newer
   * than it even when the phone's clock went back, so the removal never takes it.
   */
  #now(): number {
    this.#clock = Math.max(Date.now(), this.#clock + 1);

    return this.#clock;
  }

  /**
   * Moves the clock past the downloads in `store`, the stamps of `removals`, and the sign-outs at
   * `signOuts`, so a download added after a sign-out a launch has not finished is never taken for
   * one added before it.
   */
  #seeClock(
    store: DownloadStore,
    removals: ReadonlyArray<Removal>,
    signOuts: ReadonlyArray<number>,
  ): void {
    this.#clock = [
      ...store.downloads.map((download) => download.addedAt),
      ...removals.map((removal) => removal.stamp),
      ...signOuts,
    ].reduce((latest, time) => Math.max(latest, time), this.#clock);
  }

  /** Runs `run`. Once the core answers, even with a refusal, the removals waiting on it are told now. */
  async #call<A>(run: () => Promise<A>): Promise<Result.Result<A, unknown>> {
    const result = await attempt(run);

    if (Result.isSuccess(result) || refusedForGood(result.failure)) this.#answered();

    return result;
  }

  /** Tells the core now about the removals it has not taken, and starts the timer's delay over. */
  #answered(): void {
    if (this.#disposed) return;
    clearTimeout(this.#tellTimer);
    this.#tellTimer = undefined;
    this.#tellDelay = TELL_RETRY_MS.first;
    this.#tellAll();
  }

  /**
   * Tells the core about every removal it has not acknowledged and has not refused for good, once
   * the engine has started.
   */
  #tellAll(): void {
    if (!this.#confirmed) return;

    for (const removal of this.#removals.values()) {
      if (!this.#refused.has(removal.folder)) void this.#tell(removal);
    }
  }

  /**
   * Tells the core again after the next delay, while the app is in front and a removal waits for a
   * core that could not be reached. No timer runs otherwise.
   */
  #tellLater(): void {
    const waiting = [...this.#removals.keys()].some((folder) => !this.#refused.has(folder));

    if (
      !this.#confirmed ||
      this.#disposed ||
      this.#presence !== "front" ||
      this.#tellTimer !== undefined
    ) {
      return;
    }

    if (!waiting) return;

    this.#tellTimer = setTimeout(() => {
      this.#tellTimer = undefined;
      this.#tellDelay = Math.min(this.#tellDelay * 2, TELL_RETRY_MS.last);
      this.#tellAll();
    }, this.#tellDelay);
  }

  /**
   * Tells the core it no longer keeps the download of `removal`, then deletes the removal's
   * folder; fails with what stopped either. A remove of what the core no longer keeps changes
   * nothing there, so telling it again is safe.
   */
  #tell(removal: Removal): Promise<Result.Result<void, unknown>> {
    const telling = this.#telling.get(removal.folder);

    if (telling !== undefined) return telling;

    const told = this.#tellOnce(removal).finally(() => this.#telling.delete(removal.folder));

    this.#telling.set(removal.folder, told);

    return told;
  }

  async #tellOnce(removal: Removal): Promise<Result.Result<void, unknown>> {
    const answer = await this.#call(() =>
      this.#coreCalls.run(removal.id, () =>
        this.#platform.core.downloads.remove({ item: itemOf(removal.id) }),
      ),
    );

    if (Result.isFailure(answer)) {
      if (refusedForGood(answer.failure)) this.#refuse(removal.folder, true);
      else this.#tellLater();

      return Result.fail(answer.failure);
    }

    // A disposed engine deletes nothing; the next launch tells the core again and ends it.
    if (this.#disposed) return Result.void;
    this.#refuse(removal.folder, false);
    const ended = endRemoval(this.#options.disk, removal);

    if (Result.isFailure(ended)) return ended;
    this.#removals.delete(removal.folder);

    return Result.void;
  }

  /** Records whether the core refused the removal at `folder` for good, and shows whether any is. */
  #refuse(folder: string, refused: boolean): void {
    if (refused) this.#refused.add(folder);
    else this.#refused.delete(folder);

    const removalRefused = this.#refused.size > 0;

    if (removalRefused === this.#snapshot.removalRefused) return;
    this.#snapshot = { ...this.#snapshot, removalRefused };
    this.#notify();
  }

  /**
   * Whether every removal of download `id` is done, telling the core about each one still pending
   * first, even one it refused. A download added again reaches the core only after its removal
   * did. Fails with what stopped one.
   */
  async #toldAbout(id: string): Promise<Result.Result<void, unknown>> {
    const pending = [...this.#removals.values()].filter((removal) => removal.id === id);
    const told = await Promise.all(pending.map((removal) => this.#tell(removal)));

    return told.find(Result.isFailure) ?? Result.void;
  }

  /** Frees on the core a listed download this iPhone holds nothing of. */
  async #forget(id: FileId): Promise<void> {
    this.#settled.delete(id);
    // After any add of the same file still in flight, so a cancel right after Download sticks.
    await this.#call(() =>
      this.#coreCalls.run(id, () => this.#platform.core.downloads.remove({ item: itemOf(id) })),
    );
  }

  /**
   * Deletes the files of download `id` once its row says it holds no copy, as after it expired or
   * must be fetched again; its folder keeps its own copy of the row, saved first.
   */
  #empty(id: string): void {
    const download = this.#find(id);

    if (download === undefined || !holdsNoCopy(download)) return;
    this.#artwork.delete(id);
    this.#keepRecord(id);
    clearMedia(this.#options.disk, download);
  }

  #stop(id: string): void {
    const active = this.#active.get(id);

    if (active === undefined) return;
    active.cancelled = true;
    cancelFlights(active);
  }

  #find(id: string): DownloadRecord | undefined {
    return this.#snapshot.store.downloads.find((download) => download.id === id);
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  #dispatch(event: DownloadEvent, save: "now" | "soon" = "now"): void {
    if (this.#disposed) return;
    this.#held?.push(event);
    this.#snapshot = { ...this.#snapshot, store: reduce(this.#snapshot.store, event) };

    if (save === "now") {
      this.#notify();
      this.#save();
    } else {
      this.#showTimer ??= setTimeout(() => {
        this.#showTimer = undefined;
        this.#notify();
      }, SHOW_EVERY_MS);
      this.#saveTimer ??= setTimeout(() => this.#save(), SAVE_EVERY_MS);
    }
  }

  /**
   * Saves the store, and shows whether it reached the disk; one that failed is tried again later.
   * While the index cannot be read, it is read again instead, and nothing is saved over it. An
   * index that did not read whole is moved aside first; while it cannot be, nothing is saved over
   * it.
   */
  #save(): void {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;

    if (this.#held !== null) {
      this.#load(readIndex(this.#options.disk));

      return;
    }

    if (this.#unreadableInPlace) {
      this.#unreadableInPlace = Result.isFailure(setAsideIndex(this.#options.disk));
    }

    const save =
      !this.#unreadableInPlace &&
      Result.isSuccess(saveIndex(this.#options.disk, this.#snapshot.store))
        ? "saved"
        : "failed";

    if (save === "failed" && !this.#disposed) {
      this.#saveTimer = setTimeout(() => this.#save(), SAVE_RETRY_MS);
    }

    if (save === this.#snapshot.save) return;
    this.#snapshot = { ...this.#snapshot, save };
    this.#notify();
  }

  /**
   * Whether the index on disk holds every download kept now, saving it first when the last save
   * failed. A transfer starts only then, so a video never lands for a download whose row is on no
   * disk.
   */
  #indexCurrent(): boolean {
    if (this.#snapshot.save !== "saved") this.#save();

    return this.#snapshot.save === "saved";
  }

  /** The downloads of `ids` still kept. */
  #rows(ids: ReadonlyArray<FileId>): ReadonlyArray<DownloadRecord> {
    const kept = new Map(this.#snapshot.store.downloads.map((download) => [download.id, download]));

    return ids.flatMap((id) => Option.toArray(Option.fromNullishOr(kept.get(id))));
  }

  /**
   * Saves the own copy of each download, from the launch, that lacks one or holds an older one,
   * `COPIES_PER_TURN` per turn of the event loop, and marks the rows whose folders were made.
   */
  #keepCopies(): void {
    const now = this.#copiesLeft.slice(0, COPIES_PER_TURN);

    this.#copiesLeft = this.#copiesLeft.slice(COPIES_PER_TURN);

    const made = keepRecords(this.#options.disk, this.#rows(now)).filter(
      (download) => !download.hasFolder,
    );

    if (made.length > 0) {
      this.#dispatch(DownloadEvent.FoldersMade({ ids: made.map((download) => download.id) }));
    }

    this.#copyTimer =
      this.#copiesLeft.length > 0 ? setTimeout(() => this.#keepCopies(), 0) : undefined;
  }

  /**
   * Saves a download's own copy of its row, making its folder when it has none: when it is added,
   * when its transfer starts and lands, and before its files are emptied. A copy that fails to
   * save is saved again at the next launch.
   */
  #keepRecord(id: string): void {
    const download = this.#find(id);

    if (download === undefined || Result.isFailure(keepRecord(this.#options.disk, download))) {
      return;
    }

    if (!download.hasFolder) this.#dispatch(DownloadEvent.FoldersMade({ ids: [download.id] }));
  }

  #reconsider(): void {
    const { network, settings } = this.#snapshot;

    if (this.#active.size > 0 && !mayTransfer(network, settings.wifiOnly)) {
      const wifi = network.connected && settings.wifiOnly;

      for (const active of this.#active.values()) this.#pauseForNetwork(active, wifi);

      return;
    }

    this.#pump();
  }

  /** Stops a transfer for the network: what its partial file kept stays for its next run. */
  #pauseForNetwork(active: Active, wifi: boolean): void {
    if (active.pausing) return;
    active.pausing = true;
    cancelFlights(active);
    this.#dispatch(DownloadEvent.Waiting({ id: active.id, wifi }));
  }

  #pump(): void {
    if (!this.#started || this.#active.size >= MAX_RUNS || this.#disposed) return;
    const { store, network, settings } = this.#snapshot;
    const next = nextToRun(store, new Set(this.#active.keys()));

    if (next === null) return;

    if (!mayTransfer(network, settings.wifiOnly)) {
      if (network.connected && settings.wifiOnly) {
        for (const download of store.downloads) {
          if (download.phase === "queued") {
            this.#dispatch(DownloadEvent.Waiting({ id: download.id, wifi: true }));
          }
        }
      }

      return;
    }

    const active: Active = {
      id: next.id,
      flights: [],
      kept: 0,
      asked: 0,
      generation: 0,
      piecesFit: false,
      lease: null,
      cancelled: false,
      pausing: false,
    };

    this.#active.set(next.id, active);
    void this.#run(next, active)
      .catch(() => undefined)
      .finally(() => {
        if (this.#active.get(next.id) === active) this.#active.delete(next.id);

        const left = this.#find(next.id);

        if (left?.phase === "queued" && !active.cancelled) {
          this.#dispatch(DownloadEvent.Interrupted({ id: next.id, error: SERVER_UNAVAILABLE }));
        }

        this.#pump();
      });

    this.#pump();
  }

  #stopped(active: Active): boolean {
    return active.cancelled || active.pausing || this.#disposed;
  }

  #interrupt(active: Active, message: string): void {
    if (active.cancelled) return;
    this.#dispatch(DownloadEvent.Interrupted({ id: active.id, error: message }));
  }

  /** How a download of `sizeBytes` with `kept` saved goes on now, where the app is (`planOf`). */
  #planFor(kept: number, sizeBytes: number): Plan {
    return planOf(kept, sizeBytes, this.#options.disk.freeBytes(), this.#presence);
  }

  /** Has the core keep the download on this device, at the person's download quality here. */
  async #confirm(download: DownloadRecord, active: Active): Promise<boolean> {
    if (this.#find(download.id)?.added ?? download.added) return true;

    const told = await this.#toldAbout(download.id);

    if (Result.isFailure(told)) {
      if (!this.#stopped(active)) {
        this.#interrupt(
          active,
          refusedForGood(told.failure) ? failureLine(told.failure) : SERVER_UNAVAILABLE,
        );
      }

      return false;
    }

    if (this.#stopped(active)) return false;

    const added = await this.#call(() =>
      this.#coreCalls.run(download.id, () =>
        this.#platform.core.downloads.add({ item: itemOf(download.id) }),
      ),
    );

    if (this.#stopped(active)) return false;

    if (Result.isFailure(added)) {
      this.#interrupt(active, failureLine(added.failure));

      return false;
    }

    this.#dispatch(DownloadEvent.Confirmed({ id: download.id }));

    return true;
  }

  /** The file and episode the player needs offline, which `movies.play.start` describes once. */
  async #describe(download: DownloadRecord, active: Active): Promise<KeptPlayback | null> {
    const known = this.#find(download.id)?.playback ?? null;

    if (known !== null) return known;

    const start = await this.#call(() =>
      this.#platform.movies.play.start({
        titleId: download.titleId,
        fileId: download.id,
        ...Option.match(Option.fromNullishOr(download.episodeId), {
          onNone: () => ({}),
          onSome: (episodeId) => ({ episodeId }),
        }),
      }),
    );

    if (this.#stopped(active)) return null;

    if (Result.isFailure(start)) {
      this.#interrupt(active, failureLine(start.failure));

      return null;
    }

    const playback = Option.getOrNull(keptPlaybackOf(start.success));

    if (playback === null) {
      this.#interrupt(active, DOWNLOAD_STOPPED);

      return null;
    }

    this.#dispatch(DownloadEvent.Described({ id: download.id, playback }));

    return playback;
  }

  /**
   * A ticket for the file's current revision. A download the person may no longer keep expires,
   * and one whose file is gone is removed; both answer null.
   */
  async #ticket(download: DownloadRecord, active: Active): Promise<Ticket | null> {
    const fetched = await this.#call(() =>
      this.#platform.core.downloads.fetch({ item: itemOf(download.id) }),
    );

    if (this.#stopped(active)) return null;

    if (Result.isFailure(fetched)) {
      this.#interrupt(active, failureLine(fetched.failure));

      return null;
    }

    const answer = fetched.success;

    if (answer.state === "available") return answer;

    if (answer.state === "expired") this.#expire(download.id);
    else this.#remove(download.id);

    return null;
  }

  async #prepare(
    download: DownloadRecord,
    playback: KeptPlayback,
    active: Active,
    state: Preparation,
  ): Promise<{ readonly ticket: Ticket; readonly ready: DownloadReady } | null> {
    if (this.#stopped(active)) return null;

    const ticket =
      state.ticket !== null && state.ticket.expiresAt - Date.now() > TICKET_MARGIN_MS
        ? state.ticket
        : await this.#ticket(download, active);

    if (ticket === null) return null;

    const answer = await prepareDownload(
      startedOf(download, playback, ticket, this.#options.mediaUrl),
      ticket.quality,
    );

    if (this.#stopped(active)) return null;

    if (Result.isFailure(answer)) {
      const step = afterDownloadFailure(answer.failure);

      if (DownloadStep.$is("Interrupt")(step) || state.restarts >= MAX_RESTARTS) {
        this.#interrupt(
          active,
          DownloadStep.$is("Interrupt")(step) ? step.message : SERVER_UNAVAILABLE,
        );

        return null;
      }

      if (DownloadStep.$is("Refetch")(step)) {
        return this.#prepare(download, playback, active, {
          ticket: null,
          restarts: state.restarts + 1,
        });
      }

      await sleep(BUSY_RETRY_MS);

      return this.#prepare(download, playback, active, state);
    }

    const response = answer.success;

    if (Predicate.isTagged(response, "Ready")) return { ticket, ready: response };

    const received = this.#find(download.id)?.receivedBytes ?? 0;

    if (Plan.$is("Short")(this.#planFor(received, response.estimatedBytes))) {
      this.#dispatch(
        DownloadEvent.NoSpace({
          id: download.id,
          totalBytes: response.estimatedBytes,
          keptBytes: received,
        }),
      );

      return null;
    }

    this.#dispatch(
      DownloadEvent.Preparing({
        id: download.id,
        progress: response.progress,
        estimatedBytes: response.estimatedBytes,
      }),
    );
    await sleep(PREPARE_EVERY_MS);

    return this.#prepare(download, playback, active, { ticket, restarts: state.restarts });
  }

  async #keepCompanions(
    download: DownloadRecord,
    ready: DownloadReady,
  ): Promise<ReadonlySet<string>> {
    const kept = await Promise.all(
      ready.subtitles.map(async (subtitle) =>
        (await this.#options.disk.fetch(
          subtitle.url,
          itemPath(download.id, subtitleFile(subtitle.id)),
        ))
          ? subtitle.id
          : null,
      ),
    );

    const picture = artworkUrl(this.#options.mediaUrl, pictureOf(download), "card");

    if (picture !== undefined) {
      await this.#options.disk.fetch(picture, itemPath(download.id, ARTWORK_FILE));
    }

    return new Set(kept.filter(Predicate.isNotNull));
  }

  async #run(queued: DownloadRecord, active: Active): Promise<void> {
    if (!(await this.#confirm(queued, active))) return;

    const playback = await this.#describe(queued, active);

    if (playback === null || this.#stopped(active)) return;

    // Bytes that do not fit what was kept are dropped, and the transfer starts over once.
    const first = await this.#deliver(queued, playback, active);
    const outcome = first === "foreign" ? await this.#deliver(queued, playback, active) : first;

    if (outcome === "done" || outcome === "settled" || this.#stopped(active)) return;

    this.#interrupt(active, outcome === "unsaved" ? SAVE_FAILED : SERVER_UNAVAILABLE);
  }

  /**
   * Prepares the download, then transfers what its partial file lacks of the file the media
   * service serves now. The partial file's bytes count only when they are of that file
   * (`keptBytes`).
   */
  async #deliver(queued: DownloadRecord, playback: KeptPlayback, active: Active): Promise<Outcome> {
    const prepared = await this.#prepare(queued, playback, active, { ticket: null, restarts: 0 });

    if (prepared === null) return "settled";

    const { ticket, ready } = prepared;
    const probed = await this.#probe(ready.url);

    if (this.#stopped(active)) return "stopped";

    if (probed === null) return "failed";

    const served: Served = {
      revision: ticket.revision,
      source: { quality: ticket.quality, etag: probed.etag },
      sizeBytes: probed.sizeBytes,
      container: ready.container === "mov" ? "mov" : "mp4",
    };

    const download = this.#find(queued.id) ?? queued;
    const kept = keptBytes(this.#options.disk, download, served);

    const plan = this.#planFor(kept, served.sizeBytes);

    if (Plan.$is("Short")(plan)) {
      this.#dispatch(
        DownloadEvent.NoSpace({ id: queued.id, totalBytes: served.sizeBytes, keptBytes: kept }),
      );

      return "settled";
    }

    active.piecesFit = Plan.$is("Pieces")(plan);

    if (
      !this.#indexCurrent() ||
      Result.isFailure(this.#options.disk.createFolder(itemFolder(queued.id)))
    ) {
      return "unsaved";
    }

    const subtitles = await this.#keepCompanions(download, ready);

    this.#artwork.delete(queued.id);

    if (this.#stopped(active)) return "stopped";

    this.#dispatch(
      DownloadEvent.Delivering({
        id: queued.id,
        delivery: { ...deliveryOf(ready, subtitles), sizeBytes: served.sizeBytes },
        revision: served.revision,
        source: served.source,
        receivedBytes: kept,
      }),
    );
    this.#keepRecord(queued.id);
    active.kept = kept;
    active.lease = { url: ready.url, expiresAt: ticket.expiresAt, served };

    const unwatch = this.#watchStall(queued.id, active);

    try {
      return await this.#fill(download, playback, active, active.lease);
    } finally {
      unwatch();
      cancelFlights(active);
      active.lease = null;

      // A stop loses the piece in flight: the row shows only what the partial file kept. A
      // download removed or expired keeps nothing, which its own event already says.
      if (!active.cancelled) {
        this.#dispatch(DownloadEvent.Received({ id: queued.id, bytes: active.kept }));
      }
    }
  }

  /**
   * The strong ETag and length of what the media service serves at `url`, from a `HEAD`; null
   * when it does not say them.
   */
  async #probe(url: string): Promise<{ readonly etag: string; readonly sizeBytes: number } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

    try {
      const response = await fetch(url, { method: "HEAD", signal: controller.signal });
      const etag = response.headers.get("etag");
      const sizeBytes = Number(response.headers.get("content-length") ?? Number.NaN);

      return response.ok &&
        etag !== null &&
        !etag.startsWith("W/") &&
        Number.isSafeInteger(sizeBytes) &&
        sizeBytes > 0
        ? { etag, sizeBytes }
        : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Transfers what the partial file lacks, a piece at a time, joining each piece as it lands, then
   * moves the whole file into place once it is exactly as long as served. The first piece asks
   * again for the last kept bytes, which must match. Every request carries the ETag in `If-Range`,
   * so a server whose file changed answers with the whole new file, never a range of it.
   */
  async #fill(
    download: DownloadRecord,
    playback: KeptPlayback,
    active: Active,
    { served }: Lease,
  ): Promise<Outcome> {
    const disk = this.#options.disk;
    const partial = itemPath(download.id, partialFile(served.container));
    const filled = await this.#fillFrom(download, playback, active, partial, active.kept > 0);

    if (filled !== "done") return filled;

    if (Result.getOrNull(disk.size(partial)) !== served.sizeBytes) {
      disk.remove(partial);

      return "foreign";
    }

    if (Result.isFailure(disk.move(partial, itemPath(download.id, videoFile(served.container))))) {
      return "unsaved";
    }

    this.#dispatch(DownloadEvent.Finished({ id: download.id }));
    this.#keepRecord(download.id);

    return "done";
  }

  /**
   * Transfers and joins the next piece, then each one after it, until the partial file holds the
   * whole video; `check` for the first piece of a transfer.
   */
  async #fillFrom(
    download: DownloadRecord,
    playback: KeptPlayback,
    active: Active,
    partial: string,
    check: boolean,
  ): Promise<Outcome> {
    const sizeBytes = active.lease?.served.sizeBytes ?? 0;

    if (active.kept >= sizeBytes) return "done";

    const flight = active.flights[0] ?? (await this.#ask(download, playback, active, check));

    if (this.#stopped(active)) return "stopped";

    if (flight === null) return "settled";

    const landed = await flight.landed;
    const current = active.flights[0] === flight;

    if (current) active.flights.shift();

    if (this.#stopped(active)) return "stopped";

    // A request the whole file replaced as the app left: its bytes are not needed.
    if (!current) {
      if (landed) this.#options.disk.remove(flight.path);

      return this.#fillFrom(download, playback, active, partial, false);
    }

    if (!landed) return "failed";

    const joined = await this.#join(active, partial, flight, sizeBytes);

    return joined === "done" ? this.#fillFrom(download, playback, active, partial, false) : joined;
  }

  /**
   * Starts the request for the next piece: from the last kept byte, or `OVERLAP_BYTES` before it
   * when `check`, up to `PIECE_BYTES` further, as `planOf` decides for where the app is: out of
   * the front, the rest, or the whole file once the saved bytes are given up. A download no way
   * fits stops on the storage-full path. A ticket about to expire is replaced first; null when
   * preparing again settled the download, or it does not fit.
   */
  async #ask(
    download: DownloadRecord,
    playback: KeptPlayback,
    active: Active,
    check: boolean,
  ): Promise<Flight | null> {
    const lease = await this.#renewed(download, playback, active);

    if (lease === null) return null;

    const sizeBytes = lease.served.sizeBytes;

    const plan =
      this.#presence === "front" && active.piecesFit
        ? Plan.Pieces()
        : this.#planFor(active.kept, sizeBytes);

    if (Plan.$is("Pieces")(plan) && this.#presence === "front") active.piecesFit = true;

    if (Plan.$is("Short")(plan)) {
      this.#dispatch(
        DownloadEvent.NoSpace({ id: active.id, totalBytes: sizeBytes, keptBytes: active.kept }),
      );

      return null;
    }

    if (Plan.$is("Whole")(plan)) return this.#askWhole(active, lease);

    const from = check ? Math.max(0, active.kept - OVERLAP_BYTES) : active.kept;
    const to = Plan.$is("Rest")(plan) ? sizeBytes : Math.min(sizeBytes, active.kept + PIECE_BYTES);

    return this.#launch(active, lease, from, to);
  }

  /** The transfer's lease, with a new ticket when its own is about to expire. */
  async #renewed(
    download: DownloadRecord,
    playback: KeptPlayback,
    active: Active,
  ): Promise<Lease | null> {
    const lease = active.lease;

    if (lease === null || lease.expiresAt - Date.now() > TICKET_MARGIN_MS) return lease;

    const prepared = await this.#prepare(download, playback, active, { ticket: null, restarts: 0 });

    if (prepared === null || this.#stopped(active)) return null;

    const renewed = { ...lease, url: prepared.ready.url, expiresAt: prepared.ticket.expiresAt };

    active.lease = renewed;

    return renewed;
  }

  /** Starts the request for bytes `from` up to `to` of the leased file, after those in flight. */
  #launch(active: Active, lease: Lease, from: number, to: number): Flight {
    const path = itemPath(active.id, pieceFile(from, Date.now()));
    const sizeBytes = lease.served.sizeBytes;
    let flight: Flight | null = null;

    const task = this.#options.disk.transfer(
      lease.url,
      path,
      { Range: `bytes=${String(from)}-${String(to - 1)}`, "If-Range": lease.served.source.etag },
      ({ bytesWritten }) => {
        if (flight === null || active.flights[0] !== flight) return;

        const bytes = Math.min(sizeBytes, Math.max(active.kept, from + byteCount(bytesWritten)));

        this.#dispatch(DownloadEvent.Received({ id: active.id, bytes }), "soon");
      },
    );

    const landed = task
      .downloadAsync()
      .then(
        () => true,
        () => false,
      )
      .finally(() => task.release());

    flight = { path, from, to, task, landed };
    active.flights.push(flight);
    active.asked = Math.max(active.asked, to);

    return flight;
  }

  /**
   * Joins a landed piece to the partial file: its bytes past the kept ones are appended, a slice
   * per turn of the event loop, or it becomes the partial file when nothing is kept or it is the
   * whole file. A piece that does not fit drops itself and the partial file.
   */
  async #join(
    active: Active,
    partial: string,
    flight: Flight,
    sizeBytes: number,
  ): Promise<"done" | "stopped" | "unsaved" | "foreign"> {
    const disk = this.#options.disk;
    const fit = fitOf(disk, partial, flight, active.kept, sizeBytes);

    if (PieceFit.$is("Foreign")(fit)) {
      cancelFlights(active);
      disk.remove(flight.path);
      disk.remove(partial);
      active.kept = 0;

      return "foreign";
    }

    if (PieceFit.$is("Next")(fit) && active.kept > 0) {
      const generation = active.generation;
      const appended = await this.#appendFrom(active, partial, flight, fit.skip, generation);

      if (appended !== "done") return appended;

      disk.remove(flight.path);

      // The saved bytes were given up for the whole file while this piece joined: it counts no more.
      if (active.generation !== generation) return "done";

      active.kept = flight.to;
    } else {
      if (Result.isFailure(disk.move(flight.path, partial))) return "unsaved";

      active.kept = PieceFit.$is("Whole")(fit) ? sizeBytes : flight.to;

      if (PieceFit.$is("Whole")(fit)) cancelFlights(active);
    }

    this.#dispatch(DownloadEvent.Received({ id: active.id, bytes: active.kept }), "soon");

    return "done";
  }

  /**
   * Appends the bytes of a landed piece from byte `offset` on, a slice per turn of the event loop,
   * until the saved bytes are given up (`generation` moves on).
   */
  async #appendFrom(
    active: Active,
    partial: string,
    flight: Flight,
    offset: number,
    generation: number,
  ): Promise<"done" | "stopped" | "unsaved"> {
    const length = flight.to - flight.from;

    if (offset >= length || active.generation !== generation) return "done";

    if (this.#stopped(active)) return "stopped";

    const slice = Math.min(APPEND_BYTES, length - offset);

    if (Result.isFailure(this.#options.disk.append(flight.path, partial, offset, slice))) {
      return "unsaved";
    }

    await yieldTurn();

    return this.#appendFrom(active, partial, flight, offset + slice, generation);
  }

  /**
   * Asks, as the app is covered or goes to the background, for all of the video not yet asked
   * for, in one request iOS goes on with while the app is suspended, as `planOf` decides: the rest
   * after what was asked, or the whole file in its place once the saved bytes are given up. It
   * acts once the transfer has asked for something, a piece in flight or one being joined; before
   * that, its first request asks `planOf` itself. It needs only a ticket that is still valid when
   * the request goes out.
   */
  #askRest(active: Active): void {
    const lease = active.lease;
    const sizeBytes = lease?.served.sizeBytes ?? 0;
    const from = Math.max(active.kept, active.asked);

    if (lease === null || this.#stopped(active) || active.asked === 0 || from >= sizeBytes) return;

    if (lease.expiresAt - Date.now() <= REQUEST_MARGIN_MS) return;

    Plan.$match(this.#planFor(active.kept, sizeBytes), {
      Rest: () => this.#launch(active, lease, from, sizeBytes),
      Whole: () => {
        cancelFlights(active);
        this.#askWhole(active, lease);
      },
      Pieces: () => undefined,
      Short: () => undefined,
    });
  }

  /**
   * Gives up the bytes the partial file saved, then asks for the whole file in one request, which
   * is renamed into place when it lands.
   */
  #askWhole(active: Active, lease: Lease): Flight {
    active.generation += 1;

    if (active.kept > 0) {
      this.#options.disk.remove(itemPath(active.id, partialFile(lease.served.container)));
      active.kept = 0;
      this.#dispatch(DownloadEvent.Received({ id: active.id, bytes: 0 }), "soon");
    }

    return this.#launch(active, lease, 0, lease.served.sizeBytes);
  }

  /**
   * Watches a transfer for a server that went away. An iOS background transfer waits for its
   * server instead of failing, so one without progress for a while asks the media service whether
   * it answers; when it does not, the transfer stops, keeping what its partial file holds, and the
   * download is interrupted (H19). Returns the function that stops watching.
   */
  #watchStall(id: string, active: Active): () => void {
    let lastBytes = -1;
    let since = Date.now();

    const timer = setInterval(() => {
      const bytes = this.#find(id)?.receivedBytes ?? 0;

      if (bytes !== lastBytes) {
        lastBytes = bytes;
        since = Date.now();

        return;
      }

      if (Date.now() - since < STALL_AFTER_MS || this.#stopped(active)) return;
      since = Date.now();

      void this.#reachable().then((reachable) =>
        reachable ? undefined : this.#pauseStalled(id, active),
      );
    }, STALL_CHECK_MS);

    return () => clearInterval(timer);
  }

  async #reachable(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);

    try {
      const response = await fetch(`${this.#options.mediaUrl}/api/health`, {
        signal: controller.signal,
      });

      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  #pauseStalled(id: string, active: Active): void {
    if (this.#stopped(active)) return;
    active.pausing = true;
    cancelFlights(active);
    this.#dispatch(DownloadEvent.Interrupted({ id, error: SERVER_UNAVAILABLE }));
  }
}
