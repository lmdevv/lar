import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Conflict, Internal } from "@lar-media/contracts/errors";
import type { PlayerEvent, PlayerPort } from "@lar-media/sdk/effect";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordDownloadViewing } from "@/components/downloads/download-viewing";
import { asMediaFileId, asTitleId } from "@lar-media/movies-core/catalog";
import {
  DOWNLOADS_FOLDER,
  RECORD_FILE,
  STORE_FILE,
  UNREADABLE_STORE_FILE,
  accountFolder,
  itemPath,
  partialFile,
  removalFolder,
  videoFile,
} from "@/lib/downloads/files";
import type { DownloadDisk } from "@/lib/downloads/disk";
import {
  DownloadEvent,
  EMPTY_STORE,
  PIECE_BYTES,
  SPACE_RESERVE_BYTES,
  piecesNeed,
  reduce,
  serializeStore,
  spaceToFree,
} from "@/lib/downloads/model";
import { sortedBy } from "@lar-media/movies-core/sorted-by";
import type {
  Delivery,
  DownloadStore,
  FileId,
  NewDownload,
  PendingViewing,
} from "@/lib/downloads/model";
import { NodeDisk, NodeRoot } from "@/lib/downloads/node-disk";
import { markSignedOut, prepareDownloads } from "@/lib/downloads/storage";

import { DownloadEngine } from "./download-engine";
import type { EnginePlatform } from "./download-engine";
import { readyMediaService } from "./ready-media-service";
import type { ReadyMediaService } from "./ready-media-service";

type ListPage = Awaited<ReturnType<PlatformSdk["core"]["downloads"]["list"]>>;

type Started = Awaited<ReturnType<EnginePlatform["movies"]["play"]["start"]>>;

type OfflineReport = Parameters<EnginePlatform["movies"]["play"]["reportOffline"]>[0];

/** An offline report as it reached the core, and when on the core's clock. */
interface Arrival {
  readonly report: OfflineReport;
  readonly at: number;
}

/**
 * The times the core takes from an offline report, on its own clock: the phone's moved by the
 * clock offset the report carries, or, from an app build that sends its clock as it sent the
 * report instead, by the time since then.
 */
const onCoreClock = ({ report, at }: Arrival) => {
  const skew = report.clockOffsetMs ?? at - (report.sentAt ?? Number.NaN);

  return {
    startedAt: (report.viewing?.startedAt ?? Number.NaN) + skew,
    playedAt: report.playedAt + skew,
    watchedMs: report.viewing?.watchedMs,
  };
};

/** How far the core's clock runs ahead of a phone whose clock is an hour behind. */
const PHONE_BEHIND_MS = 3_600_000;

/** What `movies.play.start` describes for a movie's file, as the core answers it. */
const startedMovie = (id: FileId): Started => ({
  titleId: asTitleId(`title-${id}`),
  episodeId: null,
  episode: null,
  file: {
    id,
    titleId: asTitleId(`title-${id}`),
    episodeId: null,
    versionName: null,
    sizeBytes: 1_000,
    probe: {
      container: "mp4",
      durationMs: 600_000,
      bitRate: null,
      video: [],
      audio: [],
      subtitles: [],
      chapters: [],
    },
    externalSubtitles: [],
    hdr: false,
    trickplay: null,
  },
  resumePositionMs: 0,
  playbackId: "playback-1",
  startedAt: 0,
  ticket: "playback-ticket",
  expiresAt: Date.now() + 3_600_000,
});

/** The core as the engine calls it: a list of what this device keeps, and the calls it records. */
class FakeCore implements EnginePlatform {
  readonly calls: Array<string> = [];
  /** Whether it describes files and hands out tickets, as a core serving downloads does. */
  serves = false;
  /** Whether it can be reached; one out of reach refuses every remove. */
  online = true;
  /** Whether it fails every offline report, as a core with a fault does. */
  refusesReports = false;
  /** How long it takes to answer an offline report, as over a slow network. */
  answerMs = 0;
  /** How far its clock runs ahead of the phone's. */
  aheadMs = 0;
  /** How long a reading of its clock takes to come back; it reads the clock halfway. */
  readingMs = 0;
  /**
   * Whether its socket shuts with the next offline report on its way, so the report waits for it
   * to open again, as a Convex client sends a call again with its arguments on reconnect.
   */
  shutsWithReport = false;
  /** The offline progress that reached it. */
  readonly reports: Array<Arrival> = [];
  /** What it answers every remove with once it refuses them for good; null takes them. */
  refusal: Error | null = null;
  /** The revision and quality of the file its download tickets are for. */
  revision = "r1";
  quality: "standard" | "high" = "standard";
  /** How long its download tickets last. */
  ticketMs = 3_600_000;
  #page: ListPage = { page: [], isDone: true, continueCursor: "" };
  readonly #listeners = new Set<() => void>();
  /**
   * Whether its socket is open. An offline report sent while it is shut waits, and goes out once
   * it opens, as a Convex client keeps a call through an outage and sends it on reconnect.
   */
  #open = true;
  readonly #waiting: Array<() => void> = [];

  /** Shuts or opens its socket, as a server going out of reach and coming back does. */
  setOpen(open: boolean): void {
    this.#open = open;

    if (open) for (const send of this.#waiting.splice(0)) send();
  }

  /** Runs `call` now while the socket is open, else once it opens. */
  #whenOpen<A>(call: () => Promise<A>): Promise<A> {
    if (this.#open) return call();

    return new Promise((resolve) => {
      this.#waiting.push(() => {
        resolve(call());
      });
    });
  }

  /** Lists `ids` as kept on this device at revision `r1`, and tells the engine. */
  lists(ids: ReadonlyArray<FileId>): void {
    this.states(
      ids.map((id) => ({
        item: { kind: "file", id },
        state: "available",
        revision: "r1",
        extrasRevision: null,
        quality: "standard",
        bytes: 1,
        label: id,
      })),
    );
  }

  /** Lists `page` as what this device keeps, and tells the engine. */
  states(page: ListPage["page"]): void {
    this.#page = { page, isDone: true, continueCursor: "" };

    for (const listener of this.#listeners) listener();
  }

  /** The files the core lists for this device, and so counts against its space. */
  listing(): ReadonlyArray<string> {
    return this.#page.page.map((row) => row.item.id);
  }

  readonly core: EnginePlatform["core"] = {
    server: {
      time: () =>
        this.#whenOpen(async () => {
          if (this.readingMs > 0) await settle(this.readingMs / 2);
          const serverTime = this.#serverNow();

          if (this.readingMs > 0) await settle(this.readingMs / 2);

          return { serverTime };
        }),
    },
    downloads: {
      list: Object.assign(() => Promise.resolve(this.#page), {
        watch: () => ({
          subscribe: (onChange: () => void) => {
            this.#listeners.add(onChange);

            return () => {
              this.#listeners.delete(onChange);
            };
          },
          getSnapshot: () => ({ status: "success", data: this.#page }) as const,
        }),
        preload: () => Promise.resolve(),
      }),
      add: ({ item }) => {
        this.calls.push(`add:${item.id}`);

        return Promise.resolve(null);
      },
      remove: ({ item }) => {
        this.calls.push(`remove:${item.id}`);

        if (!this.online) return Promise.reject(new Error("The core is out of reach."));

        if (this.refusal !== null) return Promise.reject(this.refusal);

        if (this.#page.page.some((row) => row.item.id === item.id)) {
          this.states(this.#page.page.filter((row) => row.item.id !== item.id));
        }

        return Promise.resolve(null);
      },
      fetch: ({ item }) =>
        this.serves
          ? Promise.resolve({
              state: "available",
              revision: this.revision,
              quality: this.quality,
              bytes: 900_000,
              resource: { kind: item.kind, id: item.id },
              ticket: "download-ticket",
              expiresAt: Date.now() + this.ticketMs,
            } as const)
          : Promise.reject(new Error("This core fetches no ticket.")),
    },
  };

  readonly movies: EnginePlatform["movies"] = {
    play: {
      start: ({ fileId }) =>
        this.serves && fileId !== undefined
          ? Promise.resolve(startedMovie(fileId))
          : Promise.reject(new Error("This core starts no playback.")),
      reportOffline: (report) => {
        if (this.shutsWithReport) {
          this.shutsWithReport = false;
          this.setOpen(false);
        }

        return this.#whenOpen(async () => {
          this.reports.push({ report, at: this.#serverNow() });

          if (this.answerMs > 0) await settle(this.answerMs);

          if (this.refusesReports) throw new Internal({ message: "The core failed." });

          return { applied: true, watched: false };
        });
      },
    },
  };

  #serverNow(): number {
    return Date.now() + this.aheadMs;
  }
}

const dune = asMediaFileId("file-dune");

const viewing: PendingViewing = {
  startedAt: 1_000,
  fromPositionMs: 0,
  watchedMs: 60_000,
  utcOffsetMinutes: 60,
};

const arrival = asMediaFileId("file-arrival");

const stranger = asMediaFileId("file-stranger");

const delivery: Delivery = {
  sizeBytes: 12,
  container: "mp4",
  durationMs: 9_960_000,
  videoCodec: "h264",
  width: 1280,
  height: 720,
  audio: null,
  subtitles: [],
};

const source = { quality: "standard", etag: '"e1"' };

const newDownload = (id: FileId): NewDownload => ({
  id,
  titleId: asTitleId(`title-${id}`),
  episodeId: null,
  titleName: id,
  runtimeMs: 9_960_000,
  artwork: null,
});

/** A store holding `ids` downloaded and ready to play, as an earlier run saved it. */
const readyStore = (ids: ReadonlyArray<FileId>): DownloadStore =>
  ids.reduce(
    (store, id, index) =>
      [
        DownloadEvent.Added({ download: newDownload(id), at: index + 1 }),
        DownloadEvent.Confirmed({ id }),
        DownloadEvent.Delivering({ id, delivery, revision: "r1", source, receivedBytes: 0 }),
        DownloadEvent.Finished({ id }),
      ].reduce(reduce, store),
    EMPTY_STORE,
  );

/** An index of `dune` and `arrival`, ready, whose `dune` row has a phase this version does not know. */
const withUnknownPhase = (): string => {
  const [first, ...rest] = readyStore([dune, arrival]).downloads;

  return JSON.stringify({
    downloads: [Object.assign({}, first, { phase: "future-phase" }), ...rest],
    pendingProgress: [],
  });
};

/** The index main's app writes for `ids`, ready: its rows carry no `hasFolder` mark. */
const mainIndex = (ids: ReadonlyArray<FileId>): string =>
  JSON.stringify({
    downloads: readyStore(ids).downloads.map(({ hasFolder: _mark, ...row }) => row),
    pendingProgress: [],
  });

const listed = (engine: DownloadEngine): ReadonlyArray<string> =>
  engine.getSnapshot().store.downloads.map((download) => `${download.id}:${download.phase}`);

const positionsOf = (engine: DownloadEngine): ReadonlyArray<number> =>
  engine.getSnapshot().store.downloads.map((download) => download.positionMs);

const names = (path: string): ReadonlyArray<string> => readdirSync(path).toSorted();

const everythingUnder = (path: string): ReadonlyArray<string> =>
  readdirSync(path, { recursive: true, encoding: "utf8" }).map((name) => join(path, name));

/** Lets the engine's promises and zero-delay timers run, or waits `ms` for a transfer's bytes. */
const settle = (ms = 5): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** A player whose picture moves with the clock while it plays, from the start of the video. */
class FakePlayer implements PlayerPort {
  #paused = true;
  #positionMs = 0;
  #since = Date.now();
  readonly #listeners = new Set<(event: PlayerEvent) => void>();

  readonly positionMs = (): number =>
    this.#positionMs + (this.#paused ? 0 : Date.now() - this.#since);
  readonly isPaused = (): boolean => this.#paused;
  readonly isBuffering = (): boolean => false;
  readonly playbackRate = (): number => 1;
  readonly setPlaybackRate = (): void => undefined;
  readonly seek = (positionMs: number): void => {
    this.#move(this.#paused);
    this.#positionMs = positionMs;
    this.#emit("seeked");
  };
  readonly play = (): Promise<void> => {
    this.#move(false);
    this.#emit("playing");

    return Promise.resolve();
  };
  readonly finish = (): void => {
    this.#move(true);
    this.#emit("ended");
  };
  readonly pause = (): void => {
    this.#move(true);
    this.#emit("paused");
  };
  readonly subscribe = (listener: (event: PlayerEvent) => void): (() => void) => {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  };

  #move(paused: boolean): void {
    this.#positionMs = this.positionMs();
    this.#since = Date.now();
    this.#paused = paused;
  }

  #emit(event: PlayerEvent): void {
    for (const listener of this.#listeners) listener(event);
  }
}

/** A video a little over two pieces long, which ends partway through its third. */
const SIZE = 2 * PIECE_BYTES + 12 * 1024 ** 2 + 345;

/** The kept bytes a transfer's first request asks for again. */
const OVERLAP = 64 * 1024;

const video = randomBytes(SIZE);

/** What a server was asked for its video: each request's range, and the body bytes it sent. */
interface Asked {
  readonly ranges: ReadonlyArray<string | null>;
  readonly bytes: number;
}

/** The video requests `service` got from the `from`th on. */
const since = (service: ReadyMediaService, from: number): Asked => {
  const asked = service.requests.slice(from).filter((request) => request.method === "GET");

  return {
    ranges: asked.map((request) => request.range),
    bytes: asked.reduce((total, request) => total + request.bytes, 0),
  };
};

/** Kills the app: nothing more reaches the disk, and no transfer of it lands. */
const kill = (engine: DownloadEngine, disk: NodeDisk): void => {
  disk.killAt(1);
  engine.dispose();
};

const ready = (engine: DownloadEngine): Promise<void> =>
  vi.waitFor(() => expect(listed(engine)).toStrictEqual([`${dune}:ready`]), {
    timeout: 20_000,
  });

/** Leaves `free` bytes free on `disk` beyond the reserve every download keeps. */
const leaveFree = (disk: NodeDisk, free: number): void => {
  disk.capacity = disk.capacity - disk.freeBytes() + SPACE_RESERVE_BYTES + free;
};

/** Free space around what a download with `saved` of `size` needs, beside the reserve. */
const bands = (size: number, saved: number): ReadonlyArray<number> => {
  const left = size - saved;

  return [left - 1024 ** 2, left + 1024 ** 2, left + PIECE_BYTES + 1024 ** 2, 2 * left + 1024 ** 2];
};

describe("DownloadEngine", () => {
  let root = "";
  let core = new FakeCore();
  const launched: Array<DownloadEngine> = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lar-downloads-"));
    core = new FakeCore();
  });

  afterEach(() => {
    for (const engine of launched.splice(0)) engine.dispose();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  const launch = (
    disk: DownloadDisk = new NodeDisk(root),
    mediaUrl = "http://media.test",
  ): DownloadEngine => {
    const engine = new DownloadEngine(core, {
      disk,
      mediaUrl,
      settings: { wifiOnly: false },
    });

    launched.push(engine);

    return engine;
  };

  /** What an earlier run left: the index of `ids`, ready, and each one's video. */
  const keep = (ids: ReadonlyArray<FileId>, folder: string = root): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, STORE_FILE), serializeStore(readyStore(ids)));

    for (const id of ids) {
      mkdirSync(join(folder, id), { recursive: true });
      writeFileSync(join(folder, itemPath(id, videoFile("mp4"))), "video bytes!");
    }
  };

  const filesUnder = (path: string): ReadonlyArray<string> =>
    readdirSync(join(root, path), { recursive: true, encoding: "utf8" });

  /** Starts `engine`, has the core list `ids` for this device, and waits for it to follow. */
  const follow = async (engine: DownloadEngine, ids: ReadonlyArray<FileId>): Promise<void> => {
    engine.start();
    core.lists(ids);
    await settle();
  };

  /**
   * An engine started on fake timers over `dune` and `arrival`, ready, that removed `arrival` while
   * the core was out of reach.
   */
  const removedOffline = async (): Promise<DownloadEngine> => {
    vi.useFakeTimers();
    keep([dune, arrival]);
    const engine = launch();

    engine.setNetwork({ connected: true, wifi: true });
    engine.start();
    core.lists([dune, arrival]);
    await vi.advanceTimersByTimeAsync(0);
    core.online = false;
    await engine.remove(arrival);
    await vi.advanceTimersByTimeAsync(0);

    expect(core.listing()).toStrictEqual([dune, arrival]);

    return engine;
  };

  it("keeps every download when a save runs out of space", () => {
    keep([dune, arrival]);
    const disk = new NodeDisk(root);
    const engine = launch(disk);

    disk.full = true;
    engine.played(dune, 60_000, 9_960_000, viewing);

    expect(listed(launch(disk))).toStrictEqual([`${dune}:ready`, `${arrival}:ready`]);
  });

  it("lists the downloads as before or after a save, wherever in it the app is killed", () => {
    const before = { listed: [`${dune}:ready`, `${arrival}:ready`], positions: [0, 0] };
    const after = { listed: before.listed, positions: [60_000, 0] };

    const outcomes = [1, 2, 3, 4].map((nth) => {
      const folder = join(root, `killed-at-${nth}`);

      keep([dune, arrival], folder);
      const disk = new NodeDisk(folder);
      const engine = launch(disk);

      disk.killAt(nth);
      engine.played(dune, 60_000, 9_960_000, viewing);
      const relaunched = launch(new NodeDisk(folder));

      return { listed: listed(relaunched), positions: positionsOf(relaunched) };
    });

    // A save writes the new copy (1), deletes the old index (2), and moves the copy in (3).
    expect(outcomes).toStrictEqual([before, before, after, after]);
  });

  it("shows a save that ran out of space as failed, and saves again once there is room", () => {
    vi.useFakeTimers();
    keep([dune]);
    const disk = new NodeDisk(root);
    const engine = launch(disk);
    const heard: Array<string> = [];

    engine.subscribe(() => heard.push(engine.getSnapshot().save));
    disk.full = true;
    engine.played(dune, 60_000, 9_960_000, viewing);

    expect(engine.getSnapshot().save).toBe("failed");
    expect(heard).toContain("failed");
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);

    disk.full = false;
    vi.advanceTimersByTime(30_000);

    expect(engine.getSnapshot().save).toBe("saved");
    expect(positionsOf(launch())).toStrictEqual([60_000]);
  });

  it("forgets nothing when the index was cut short", async () => {
    const unreadable = '{"downloads":[{"id":"file-du';

    keep([dune]);
    writeFileSync(join(root, STORE_FILE), unreadable);
    const engine = launch();

    engine.start();
    core.lists([dune]);
    await settle();
    engine.dispose();

    expect(core.calls).toStrictEqual([]);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(
      readdirSync(root).some(
        (name) => name.endsWith(".json") && readFileSync(join(root, name), "utf8") === unreadable,
      ),
    ).toBe(true);
  });

  it("rebuilds the downloads an unreadable index lost from their own folders, ready to play", async () => {
    keep([dune, arrival]);
    launch().dispose();
    writeFileSync(join(root, STORE_FILE), "not an index");

    const engine = launch();

    engine.start();
    core.lists([dune, arrival]);
    await settle();

    expect(listed(engine).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
    expect(
      engine.getSnapshot().store.downloads.map((download) => engine.videoUri(download)),
    ).not.toContain(null);
    expect(core.calls).toStrictEqual([]);
    expect(readFileSync(join(root, UNREADABLE_STORE_FILE), "utf8")).toBe("not an index");
    expect(listed(launch()).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
  });

  it("takes downloads without an index for an unreadable index, not a first run", async () => {
    keep([dune]);
    launch().dispose();
    rmSync(join(root, STORE_FILE));

    const engine = launch();

    engine.start();
    core.lists([dune]);
    await settle();

    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);
    expect(core.calls).toStrictEqual([]);
  });

  it("frees on the core what it lists on a first run, when this iPhone holds nothing", async () => {
    const engine = launch();

    engine.start();
    core.lists([stranger]);
    await settle();

    expect(listed(engine)).toStrictEqual([]);
    expect(core.calls).toStrictEqual([`remove:${stranger}`]);
  });

  it("keeps the folder of a download a kill stopped partway, and queues it again", () => {
    keep([dune]);

    const stopped = [
      DownloadEvent.Added({ download: newDownload(arrival), at: 9 }),
      DownloadEvent.Confirmed({ id: arrival }),
      DownloadEvent.Delivering({
        id: arrival,
        delivery,
        revision: "r1",
        source,
        receivedBytes: 0,
      }),
    ].reduce(reduce, readyStore([dune]));

    writeFileSync(join(root, STORE_FILE), serializeStore(stopped));
    mkdirSync(join(root, arrival));
    writeFileSync(join(root, itemPath(arrival, videoFile("mp4"))), "video");

    expect(listed(launch())).toStrictEqual([`${dune}:ready`, `${arrival}:queued`]);
    expect(filesUnder(arrival)).toContain(videoFile("mp4"));
  });

  it("keeps the files no download owns, since only a recorded removal deletes any", async () => {
    keep([dune]);
    const engine = launch();

    await follow(engine, [dune]);
    engine.dispose();
    mkdirSync(join(root, stranger));
    writeFileSync(join(root, itemPath(stranger, videoFile("mp4"))), "video bytes!");
    writeFileSync(join(root, "stray.part"), "left by a crash");
    const before = filesUnder("").toSorted();
    const relaunched = launch();

    await follow(relaunched, [dune]);
    relaunched.dispose();

    expect(filesUnder("").toSorted()).toStrictEqual(before);
    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);
    expect(core.calls).toStrictEqual([]);
  });

  it("keeps a folder main left without a copy, and the core's row for it", async () => {
    keep([dune]);
    mkdirSync(join(root, stranger));
    writeFileSync(join(root, itemPath(stranger, videoFile("mp4"))), "video bytes!");

    const engine = launch();

    await follow(engine, [dune, stranger]);
    engine.dispose();
    launch().dispose();

    expect(filesUnder(stranger)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
  });

  it("shows the downloads from their own copies while the index cannot be read", () => {
    keep([dune]);
    launch().dispose();
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE);
    const engine = launch(disk);

    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);
    expect(engine.getSnapshot().save).toBe("unread");
  });

  it("keeps what changed while the index could not be read once it reads", () => {
    vi.useFakeTimers();
    keep([dune, arrival]);
    launch().dispose();
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE, 1);
    const engine = launch(disk);

    engine.played(dune, 60_000, 9_960_000, viewing);
    void engine.remove(arrival);
    vi.advanceTimersByTime(30_000);

    expect(engine.getSnapshot().save).toBe("saved");
    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);
    expect(positionsOf(launch())).toStrictEqual([60_000]);
    expect(names(root)).not.toContain(arrival);
  });

  it("sends each viewing of a download with its progress, and keeps one the core failed", async () => {
    vi.useFakeTimers();
    keep([dune]);
    const engine = launch();

    engine.setNetwork({ connected: true, wifi: true });
    engine.start();
    core.lists([dune]);
    await vi.advanceTimersByTimeAsync(0);

    const rewatch = { startedAt: 90_000, fromPositionMs: 60_000, watchedMs: 30_000 };
    const later = { ...viewing, ...rewatch };

    core.refusesReports = true;
    engine.played(dune, 60_000, 9_960_000, viewing);
    engine.played(dune, 90_000, 9_960_000, later);
    await vi.advanceTimersByTimeAsync(0);
    core.refusesReports = false;
    engine.played(dune, 95_000, 9_960_000, { ...later, watchedMs: 35_000 });
    await vi.advanceTimersByTimeAsync(0);

    // The second viewing, recorded while the engine read the core's clock, goes out with the
    // first; both fail.
    expect(core.reports.map(({ report }) => [report.positionMs, report.viewing])).toStrictEqual([
      [60_000, viewing],
      [90_000, later],
      [60_000, viewing],
      [95_000, { ...later, watchedMs: 35_000 }],
    ]);
    expect(engine.getSnapshot().store.pendingProgress).toStrictEqual([]);
  });

  it("reports the full duration only after the download actually ends", () => {
    const player = new FakePlayer();
    const positions: number[] = [];
    const engine = { played: (_id: string, position: number) => positions.push(position) };
    const stop = recordDownloadViewing(engine, player, dune, 60_000);

    player.seek(59_730);
    expect(positions.at(-1)).toBe(59_730);
    player.finish();
    player.pause();
    stop();
    expect(positions.at(-1)).toBe(60_000);
  });

  it("sends a viewing played while the core was out of reach once it is back, on the core's clock", async () => {
    vi.useFakeTimers();
    keep([dune]);
    const engine = launch();

    core.aheadMs = PHONE_BEHIND_MS;
    // The phone has a network, but the server is out of reach: its socket is shut.
    engine.setNetwork({ connected: true, wifi: true });
    core.setOpen(false);
    engine.start();
    core.lists([dune]);
    await vi.advanceTimersByTimeAsync(0);

    const player = new FakePlayer();
    const startedAt = Date.now();
    const stop = recordDownloadViewing(engine, player, dune, 9_960_000);

    await player.play();
    // Past the 10 second record, to 19 seconds in; then the viewer pauses and leaves the player.
    await vi.advanceTimersByTimeAsync(19_000);
    player.pause();
    stop();
    await vi.advanceTimersByTimeAsync(41_000);
    core.setOpen(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(core.reports.map(onCoreClock)).toStrictEqual([
      {
        startedAt: startedAt + PHONE_BEHIND_MS,
        playedAt: startedAt + 19_000 + PHONE_BEHIND_MS,
        watchedMs: 19_000,
      },
    ]);
    expect(engine.getSnapshot().store.pendingProgress).toStrictEqual([]);
  });

  it("sends a viewing's times on the core's clock, though a report waits through an outage on its way", async () => {
    vi.useFakeTimers();
    keep([dune]);
    const engine = launch();

    core.aheadMs = PHONE_BEHIND_MS;
    engine.setNetwork({ connected: true, wifi: true });
    engine.start();
    core.lists([dune]);
    await vi.advanceTimersByTimeAsync(0);

    const player = new FakePlayer();
    const startedAt = Date.now();
    const stop = recordDownloadViewing(engine, player, dune, 9_960_000);

    // The socket shuts with the 10 second record on its way; the viewer leaves 19 seconds in, and
    // the server is back 70 seconds later.
    core.shutsWithReport = true;
    await player.play();
    await vi.advanceTimersByTimeAsync(19_000);
    player.pause();
    stop();
    await vi.advanceTimersByTimeAsync(70_000);
    core.setOpen(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(core.reports.map(onCoreClock)).toStrictEqual(
      [10_000, 19_000].map((watchedMs) => ({
        startedAt: startedAt + PHONE_BEHIND_MS,
        playedAt: startedAt + watchedMs + PHONE_BEHIND_MS,
        watchedMs,
      })),
    );
    expect(engine.getSnapshot().store.pendingProgress).toStrictEqual([]);
  });

  it("keeps progress unsent while the core's clock cannot be measured, and sends it once it can", async () => {
    vi.useFakeTimers();
    keep([dune]);
    const engine = launch();

    core.aheadMs = PHONE_BEHIND_MS;
    engine.setNetwork({ connected: true, wifi: true });
    engine.start();
    core.lists([dune]);
    await vi.advanceTimersByTimeAsync(0);

    // Every reading of the core's clock takes 5 seconds to come back, too long to tell its offset.
    core.readingMs = 5_000;
    const playedAt = Date.now();

    engine.played(dune, 60_000, 9_960_000, viewing);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(core.reports).toStrictEqual([]);
    expect(engine.getSnapshot().store.pendingProgress).toStrictEqual([
      { fileId: dune, positionMs: 60_000, durationMs: 9_960_000, playedAt, viewing },
    ]);

    core.readingMs = 0;
    engine.setNetwork({ connected: true, wifi: true });
    await vi.advanceTimersByTimeAsync(0);

    expect(core.reports.map(onCoreClock)).toStrictEqual([
      {
        startedAt: viewing.startedAt + PHONE_BEHIND_MS,
        playedAt: playedAt + PHONE_BEHIND_MS,
        watchedMs: viewing.watchedMs,
      },
    ]);
    expect(engine.getSnapshot().store.pendingProgress).toStrictEqual([]);
  });

  it("sends a viewing's last progress, recorded while its earlier report waited for an answer", async () => {
    vi.useFakeTimers();
    keep([dune]);
    const engine = launch();

    engine.setNetwork({ connected: true, wifi: true });
    engine.start();
    core.lists([dune]);
    await vi.advanceTimersByTimeAsync(0);
    core.answerMs = 2_000;

    const player = new FakePlayer();
    const stop = recordDownloadViewing(engine, player, dune, 9_960_000);

    await player.play();
    // The 10 second record waits two seconds for its answer; the viewer leaves a second in.
    await vi.advanceTimersByTimeAsync(11_000);
    player.pause();
    stop();
    await vi.advanceTimersByTimeAsync(4_000);

    expect(
      core.reports.map(({ report }) => [report.positionMs, report.viewing?.watchedMs]),
    ).toStrictEqual([
      [10_000, 10_000],
      [11_000, 11_000],
    ]);
    expect(engine.getSnapshot().store.pendingProgress).toStrictEqual([]);
  });

  it("writes each download's own copy after the launch shows, or as it closes", async () => {
    keep([dune]);
    launch();

    expect(filesUnder(dune)).not.toContain(RECORD_FILE);

    await settle();

    expect(filesUnder(dune)).toContain(RECORD_FILE);

    rmSync(join(root, itemPath(dune, RECORD_FILE)));
    launch().dispose();

    expect(filesUnder(dune)).toContain(RECORD_FILE);
  });

  it("makes no folder for a download until the index holding it is saved", async () => {
    const media = await readyMediaService();

    launch().dispose();
    const disk = new NodeDisk(root);
    const engine = launch(disk, media.url);

    core.serves = true;
    disk.full = true;
    engine.setNetwork({ connected: true, wifi: true });
    engine.add(newDownload(dune));
    engine.start();

    await vi.waitFor(() =>
      expect(["downloading", "interrupted"]).toContain(listed(engine)[0]?.split(":")[1]),
    );
    media.close();

    expect(names(root)).toStrictEqual([STORE_FILE]);
    expect(listed(engine)).toStrictEqual([`${dune}:interrupted`]);
  });

  it("keeps a download through a read error on the first launch over main's index", async () => {
    keep([dune]);
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE, 1);
    launch(disk).dispose();

    const relaunched = launch();

    await follow(relaunched, [dune]);

    expect(names(root)).toContain(dune);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
    expect(listed(relaunched)).toStrictEqual([`${dune}:ready`]);
  });

  it("keeps the folder of a row this version cannot decode, and lists it from its own copy", async () => {
    keep([dune, arrival]);
    launch().dispose();
    writeFileSync(join(root, STORE_FILE), withUnknownPhase());

    const relaunched = launch();

    await follow(relaunched, [dune, arrival]);

    expect(names(root)).toContain(dune);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
    expect(listed(relaunched).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
  });

  it("keeps the folder of a row this version cannot decode when it has no copy", async () => {
    keep([dune, arrival]);
    writeFileSync(join(root, STORE_FILE), withUnknownPhase());
    launch().dispose();

    const relaunched = launch();

    await follow(relaunched, [dune, arrival]);

    expect(names(root)).toContain(dune);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
  });

  it("never takes a stale index.json.new over an index.json it cannot read", () => {
    keep([dune, arrival]);
    writeFileSync(join(root, `${STORE_FILE}.new`), serializeStore(readyStore([dune])));
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE);
    launch(disk).dispose();

    expect(names(root)).toContain(arrival);
    expect(filesUnder(arrival)).toContain(videoFile("mp4"));
    expect(listed(launch()).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
  });

  it("moves nothing aside and saves nothing while the index cannot be read", () => {
    keep([dune]);
    const before = readFileSync(join(root, STORE_FILE), "utf8");
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE);
    const engine = launch(disk);

    engine.played(dune, 60_000, 9_960_000, viewing);
    engine.dispose();

    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
    expect(readFileSync(join(root, STORE_FILE), "utf8")).toBe(before);
  });

  it("reads the index again once a read error passes, and lists its downloads", () => {
    vi.useFakeTimers();
    keep([dune]);
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE, 1);
    const engine = launch(disk);

    expect(listed(engine)).toStrictEqual([]);

    vi.advanceTimersByTime(30_000);

    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);
  });

  it("keeps a folder without a copy through an index rebuilt from copies", async () => {
    keep([dune]);
    launch().dispose();
    mkdirSync(join(root, stranger));
    writeFileSync(join(root, itemPath(stranger, videoFile("mp4"))), "video bytes!");
    writeFileSync(join(root, STORE_FILE), "not an index");
    launch().dispose();

    const relaunched = launch();

    await follow(relaunched, [dune, stranger]);

    expect(names(root)).toContain(stranger);
    expect(filesUnder(stranger)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
    expect(listed(relaunched)).toStrictEqual([`${dune}:ready`]);
  });

  it("rebuilds a download from download.json.new when that is its only copy", () => {
    keep([dune]);
    launch().dispose();
    renameSync(
      join(root, itemPath(dune, RECORD_FILE)),
      join(root, itemPath(dune, `${RECORD_FILE}.new`)),
    );
    writeFileSync(join(root, STORE_FILE), "not an index");

    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);
    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
  });

  it("never saves an index rebuilt from a listing of the folder that failed", async () => {
    keep([dune]);
    launch().dispose();
    writeFileSync(join(root, STORE_FILE), "not an index");
    const disk = new NodeDisk(root);

    disk.failLists();
    launch(disk).dispose();

    const relaunched = launch();

    await follow(relaunched, [dune]);

    expect(names(root)).toContain(dune);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
    expect(listed(relaunched)).toStrictEqual([`${dune}:ready`]);
  });

  it("takes a folder it cannot list for one it cannot read, not a first run", async () => {
    keep([dune]);
    launch().dispose();
    rmSync(join(root, STORE_FILE));
    const disk = new NodeDisk(root);

    disk.failLists();
    const engine = launch(disk);

    await follow(engine, [dune]);
    engine.dispose();

    const relaunched = launch();

    await follow(relaunched, [dune]);

    expect(names(root)).toContain(dune);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
    expect(listed(relaunched)).toStrictEqual([`${dune}:ready`]);
  });

  it("keeps a download an older saved index lacks, and lists it from its own copy", async () => {
    keep([dune]);
    const first = launch();

    await follow(first, [dune]);
    first.dispose();
    const older = readFileSync(join(root, STORE_FILE), "utf8");

    keep([dune, arrival]);
    const second = launch();

    await follow(second, [dune, arrival]);
    second.dispose();

    expect(filesUnder(arrival)).toContain(RECORD_FILE);

    writeFileSync(join(root, STORE_FILE), older);
    const relaunched = launch();

    expect(listed(relaunched).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
    expect(filesUnder(arrival)).toContain(videoFile("mp4"));

    await follow(relaunched, [dune, arrival]);

    expect(core.calls).toStrictEqual([]);
    expect(filesUnder(arrival)).toStrictEqual(
      expect.arrayContaining([RECORD_FILE, videoFile("mp4")]),
    );
    expect(listed(launch()).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
  });

  it("tells the core about a download removed offline once it can, after a relaunch", async () => {
    keep([dune, arrival]);
    const engine = launch();

    core.online = false;
    await engine.remove(arrival);
    engine.dispose();

    expect(names(root)).not.toContain(arrival);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));

    core.online = true;
    core.lists([dune, arrival]);
    const relaunched = launch();

    relaunched.start();
    await settle();

    expect(core.calls).toStrictEqual([`remove:${arrival}`, `remove:${arrival}`]);
    expect(core.listing()).toStrictEqual([dune]);
    expect(listed(relaunched)).toStrictEqual([`${dune}:ready`]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
  });

  it("keeps a download another build added after an unanswered removal, and tells the core nothing of that removal", async () => {
    keep([dune, arrival]);
    core.lists([dune, arrival]);
    const engine = launch();

    engine.start();
    await settle();
    core.online = false;
    await engine.remove(arrival);
    await settle();
    engine.dispose();

    // Main's app runs over the same files: it frees Arrival on the core, downloads it again, and
    // writes its row and its video. It knows nothing of the removal's folder and leaves it.
    core.online = true;
    core.lists([dune, arrival]);

    const rows = readyStore([dune, arrival]).downloads.map((row) =>
      Object.assign({}, row, {
        hasFolder: undefined,
        addedAt: row.id === arrival ? Date.now() + 1_000 : row.addedAt,
      }),
    );

    writeFileSync(join(root, STORE_FILE), JSON.stringify({ downloads: rows, pendingProgress: [] }));
    mkdirSync(join(root, arrival));
    writeFileSync(join(root, itemPath(arrival, videoFile("mp4"))), "main's new copy");
    const asked = core.calls.length;
    const back = launch();

    back.start();
    await settle();
    await settle();

    expect(core.calls.slice(asked)).toStrictEqual([]);
    expect(core.listing()).toStrictEqual([dune, arrival]);
    expect(listed(back).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
    expect(filesUnder(arrival)).toContain(videoFile("mp4"));
    expect(names(root).filter((name) => name.startsWith("removal+"))).toStrictEqual([]);
  });

  it("tells the core about a removal made offline when the network comes back", async () => {
    keep([dune, arrival]);
    core.lists([dune, arrival]);
    const engine = launch();

    engine.start();
    await settle();
    core.online = false;
    await engine.remove(arrival);
    await settle();

    expect(core.listing()).toStrictEqual([dune, arrival]);

    core.online = true;
    engine.setNetwork({ connected: true, wifi: true });
    await settle();

    expect(core.calls).toStrictEqual([`remove:${arrival}`, `remove:${arrival}`]);
    expect(core.listing()).toStrictEqual([dune]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
  });

  it("never lists a download removed while the index could not be read", async () => {
    keep([dune, arrival]);
    launch().dispose();
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE);
    const held = launch(disk);

    core.online = false;
    await held.remove(arrival);
    held.dispose();

    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);

    core.online = true;
    core.lists([dune, arrival]);
    const relaunched = launch();

    relaunched.start();
    await settle();

    expect(listed(relaunched)).toStrictEqual([`${dune}:ready`]);
    expect(core.listing()).toStrictEqual([dune]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
  });

  it("never brings back a removed download from an older index", async () => {
    keep([dune, arrival]);
    core.lists([dune, arrival]);
    const first = launch();

    first.start();
    await settle();
    first.dispose();
    const older = readFileSync(join(root, STORE_FILE), "utf8");

    core.online = false;
    const offline = launch();

    await offline.remove(arrival);
    offline.dispose();
    writeFileSync(join(root, STORE_FILE), older);

    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);

    core.online = true;
    const online = launch();

    online.start();
    await settle();
    online.dispose();
    writeFileSync(join(root, STORE_FILE), older);
    const relaunched = launch();

    relaunched.start();
    await settle();

    expect(listed(relaunched)).toStrictEqual([`${dune}:ready`]);
    expect(core.listing()).toStrictEqual([dune]);
    expect(core.calls.filter((call) => call.startsWith("add:"))).toStrictEqual([]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
  });

  it("holds while the folder cannot be listed beside a readable index, then lists every copy", async () => {
    vi.useFakeTimers();
    keep([dune, arrival]);
    launch().dispose();
    writeFileSync(join(root, STORE_FILE), serializeStore(readyStore([dune])));
    const disk = new NodeDisk(root);

    disk.failLists(1);
    const engine = launch(disk);

    engine.start();
    core.lists([dune, arrival]);

    expect(engine.getSnapshot().save).toBe("unread");
    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);

    await vi.advanceTimersByTimeAsync(30_000);

    expect(engine.getSnapshot().save).toBe("saved");
    expect(listed(engine).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
    expect(filesUnder(arrival)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
  });

  it("keeps a folder a listing left out, and lists it once a listing finds it", async () => {
    keep([dune, arrival]);
    launch().dispose();
    writeFileSync(join(root, STORE_FILE), serializeStore(readyStore([dune])));
    const disk = new NodeDisk(root);

    disk.hideFromLists(arrival);
    const engine = launch(disk);

    await follow(engine, [dune, arrival]);
    engine.dispose();

    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);
    expect(filesUnder(arrival)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);

    const relaunched = launch();

    await follow(relaunched, [dune, arrival]);

    expect(filesUnder(arrival)).toContain(videoFile("mp4"));
    expect(listed(relaunched).toSorted()).toStrictEqual([`${arrival}:ready`, `${dune}:ready`]);
    expect(core.calls).toStrictEqual([]);
  });

  it("deletes only what the person removed and what the core says is expired or gone", async () => {
    const gone = asMediaFileId("file-gone");
    const remain = asMediaFileId("file-remain");

    keep([dune, arrival, gone, remain]);
    writeFileSync(join(root, "unowned"), "a file no download owns");
    launch().dispose();
    const engine = launch();

    engine.start();
    await engine.remove(dune);

    expect(names(root)).not.toContain(dune);

    core.states([
      { item: { kind: "file", id: arrival }, state: "expired", because: "access" },
      { item: { kind: "file", id: gone }, state: "gone" },
      {
        item: { kind: "file", id: remain },
        state: "available",
        revision: "r1",
        extrasRevision: null,
        quality: "standard",
        bytes: 1,
        label: remain,
      },
    ]);
    await settle();

    expect(filesUnder(arrival)).toStrictEqual([RECORD_FILE]);
    expect(filesUnder(remain)).toContain(videoFile("mp4"));
    expect(listed(engine)).toStrictEqual([`${arrival}:expired`, `${remain}:ready`]);
    expect(core.calls).toStrictEqual([`remove:${dune}`, `remove:${gone}`]);
    expect(names(root).toSorted()).toStrictEqual(
      [arrival, remain, STORE_FILE, "unowned"].toSorted(),
    );
    expect(listed(launch())).toStrictEqual([`${arrival}:expired`, `${remain}:ready`]);
  });

  it("lists a newer index's downloads once its read error passes, never a stale index.json.new", async () => {
    vi.useFakeTimers();
    keep([dune, arrival]);
    writeFileSync(join(root, `${STORE_FILE}.new`), serializeStore(readyStore([dune])));
    const disk = new NodeDisk(root);

    disk.failReads(STORE_FILE, 1);
    const engine = launch(disk);

    expect(engine.getSnapshot().save).toBe("unread");
    expect(names(root)).toContain(arrival);
    expect(readFileSync(join(root, STORE_FILE), "utf8")).toBe(
      serializeStore(readyStore([dune, arrival])),
    );

    await vi.advanceTimersByTimeAsync(30_000);

    expect(listed(engine)).toContain(`${arrival}:ready`);
    expect(names(root)).toContain(arrival);
    expect(core.calls).toStrictEqual([]);
  });

  it("removes a download the core stops listing through a recorded removal", async () => {
    keep([dune, arrival]);
    core.lists([dune, arrival]);
    const engine = launch();

    engine.start();
    await settle();
    core.lists([dune]);
    await settle();

    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);
    expect(core.calls).toStrictEqual([`remove:${arrival}`]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);
  });

  it("tells the core about a removal before it adds the same download again", async () => {
    keep([dune, arrival]);
    core.lists([dune, arrival]);
    const engine = launch();

    core.online = false;
    await engine.remove(arrival);
    engine.add(newDownload(arrival));
    engine.dispose();

    core.online = true;
    const relaunched = launch();

    relaunched.setNetwork({ connected: true, wifi: true });
    relaunched.start();
    await settle();

    expect(core.calls).toStrictEqual([`remove:${arrival}`, `remove:${arrival}`, `add:${arrival}`]);
    expect(names(root)).toStrictEqual([arrival, dune, STORE_FILE]);
    expect(filesUnder(arrival)).not.toContain(videoFile("mp4"));
    expect(listed(relaunched).map((entry) => entry.split(":")[0])).toStrictEqual([dune, arrival]);
  });

  it("keeps a download whose removal cannot be recorded, and deletes none of it", async () => {
    keep([dune, arrival]);
    launch().dispose();
    const disk = new NodeDisk(root);

    disk.failRenames();
    const engine = launch(disk);

    await engine.remove(arrival);

    expect(listed(engine)).toStrictEqual([`${dune}:ready`, `${arrival}:ready`]);
    expect(filesUnder(arrival)).toContain(videoFile("mp4"));
    expect(core.calls).toStrictEqual([]);
  });

  it("never brings back a removed download from main's restored index once the core acknowledged it", async () => {
    keep([dune, arrival]);
    writeFileSync(join(root, STORE_FILE), mainIndex([dune, arrival]));
    const upgraded = launch();

    await follow(upgraded, [dune, arrival]);
    await upgraded.remove(arrival);
    await settle();
    upgraded.dispose();

    expect(core.listing()).toStrictEqual([dune]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);

    writeFileSync(join(root, STORE_FILE), mainIndex([dune, arrival]));
    const reopened = launch();

    expect(listed(reopened)).toStrictEqual([`${dune}:ready`]);

    await follow(reopened, [dune]);
    reopened.dispose();

    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
    expect(listed(launch())).toStrictEqual([`${dune}:ready`]);
  });

  it("never brings back a download removed on a full disk over main's index when the app dies before saving", async () => {
    keep([dune, arrival]);
    writeFileSync(join(root, STORE_FILE), mainIndex([dune, arrival]));
    const disk = new NodeDisk(root);

    disk.full = true;
    const upgrading = launch(disk);

    await follow(upgrading, [dune, arrival]);
    await upgrading.remove(arrival);
    await settle();

    expect(upgrading.getSnapshot().save).toBe("failed");
    expect(core.listing()).toStrictEqual([dune]);
    expect(readFileSync(join(root, STORE_FILE), "utf8")).toBe(mainIndex([dune, arrival]));

    // The app dies here: the next launch reads what is on disk, and no save is tried again.
    const reopened = launch();

    expect(listed(reopened)).toStrictEqual([`${dune}:ready`]);

    await settle();

    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
    expect(filesUnder(dune)).toContain(videoFile("mp4"));
  });

  it("drops a row ready to play whose folder is gone, makes it no folder, and frees it on the core", async () => {
    keep([dune]);
    writeFileSync(join(root, STORE_FILE), mainIndex([dune, arrival]));
    const engine = launch();

    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);

    await follow(engine, [dune, arrival]);

    expect(core.calls).toStrictEqual([`remove:${arrival}`]);
    expect(core.listing()).toStrictEqual([dune]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
  });

  it("keeps a queued row from main that never had a folder", async () => {
    keep([dune]);

    const queued = reduce(
      readyStore([dune]),
      DownloadEvent.Added({ download: newDownload(arrival), at: 9 }),
    );

    writeFileSync(
      join(root, STORE_FILE),
      JSON.stringify({
        downloads: queued.downloads.map(({ hasFolder: _mark, ...row }) => row),
        pendingProgress: [],
      }),
    );
    const engine = launch();

    await settle();

    expect(listed(engine)).toStrictEqual([`${dune}:ready`, `${arrival}:queued`]);
    expect(listed(launch())).toStrictEqual([`${dune}:ready`, `${arrival}:queued`]);
  });

  it("never shows a download whose removal is recorded while the folder cannot be listed", async () => {
    keep([dune, arrival]);
    const first = launch();

    await follow(first, [dune, arrival]);
    first.dispose();
    const disk = new NodeDisk(root);
    const removing = launch(disk);

    core.online = false;
    // Killed at the save after the rename, so the index still holds the removed download.
    disk.killAt(2);
    await removing.remove(arrival);
    const index = readFileSync(join(root, STORE_FILE), "utf8");

    const unlistable = new NodeDisk(root);

    unlistable.failLists();
    const held = launch(unlistable);

    expect(held.getSnapshot().save).toBe("unread");
    expect(listed(held)).toStrictEqual([`${dune}:ready`]);
    expect(names(root)).not.toContain(arrival);

    held.dispose();

    expect(readFileSync(join(root, STORE_FILE), "utf8")).toBe(index);
  });

  it("shows only what plays while the folder cannot be listed, and drops nothing until it can", async () => {
    vi.useFakeTimers();
    keep([dune]);
    writeFileSync(join(root, STORE_FILE), mainIndex([dune, arrival]));
    const disk = new NodeDisk(root);

    disk.failLists(1);
    const engine = launch(disk);

    expect(engine.getSnapshot().save).toBe("unread");
    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);
    expect(readFileSync(join(root, STORE_FILE), "utf8")).toBe(mainIndex([dune, arrival]));

    await vi.advanceTimersByTimeAsync(30_000);

    expect(engine.getSnapshot().save).toBe("saved");
    expect(listed(engine)).toStrictEqual([`${dune}:ready`]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
  });

  it("carries a recorded removal over a folder a late transfer made again, and never lists it", async () => {
    keep([dune, arrival]);
    const first = launch();

    await follow(first, [dune, arrival]);
    first.dispose();
    renameSync(join(root, arrival), join(root, removalFolder(arrival, Date.now())));
    mkdirSync(join(root, arrival));
    writeFileSync(join(root, itemPath(arrival, videoFile("mp4"))), "a late transfer's video");
    core.online = false;
    const offline = launch();

    expect(listed(offline)).toStrictEqual([`${dune}:ready`]);
    expect(names(root)).not.toContain(arrival);

    offline.dispose();
    core.online = true;
    const online = launch();

    await follow(online, [dune, arrival]);

    expect(core.calls).toStrictEqual([`remove:${arrival}`]);
    expect(core.listing()).toStrictEqual([dune]);
    expect(names(root)).toStrictEqual([dune, STORE_FILE]);
  });

  it("keeps a download added again after its removal over an older index's row for it", async () => {
    keep([dune, arrival]);
    const first = launch();

    await follow(first, [dune, arrival]);
    first.dispose();
    const older = readFileSync(join(root, STORE_FILE), "utf8");

    core.online = false;
    const offline = launch();

    await offline.remove(arrival);
    offline.add(newDownload(arrival));
    offline.dispose();
    writeFileSync(join(root, STORE_FILE), older);

    expect(listed(launch())).toStrictEqual([`${dune}:ready`, `${arrival}:queued`]);
    expect(filesUnder(arrival)).toStrictEqual([RECORD_FILE]);
  });

  it("deletes a removed download's files on a full disk, though its index cannot save", async () => {
    keep([dune, arrival]);
    const disk = new NodeDisk(root);
    const engine = launch(disk);

    await follow(engine, [dune, arrival]);
    disk.full = true;
    core.online = false;
    await engine.remove(arrival);

    const removals = names(root).filter((name) => name.startsWith("removal+"));

    expect(engine.getSnapshot().save).toBe("failed");
    expect(names(root)).not.toContain(arrival);
    expect(removals).toHaveLength(1);
    expect(filesUnder(removals[0] ?? "")).toStrictEqual([]);
  });

  describe("telling the core about a removal it did not take", () => {
    it("tells it again while the app is in front, with no new network, sync, or launch", async () => {
      await removedOffline();
      core.online = true;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(core.listing()).toStrictEqual([dune]);
      expect(names(root)).toStrictEqual([dune, STORE_FILE]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("tells it again as soon as another call to it is answered", async () => {
      const engine = await removedOffline();

      core.online = true;
      engine.played(dune, 60_000, 9_960_000, viewing);
      await vi.advanceTimersByTimeAsync(0);

      expect(core.listing()).toStrictEqual([dune]);
    });

    it("tells it nothing while the app is in the background, and again once it comes back", async () => {
      const engine = await removedOffline();

      engine.setPresence("background");
      core.online = true;
      await vi.advanceTimersByTimeAsync(600_000);

      expect(core.calls).toStrictEqual([`remove:${arrival}`]);
      expect(vi.getTimerCount()).toBe(0);

      engine.setPresence("front");
      await vi.advanceTimersByTimeAsync(0);

      expect(core.calls).toStrictEqual([`remove:${arrival}`, `remove:${arrival}`]);
      expect(core.listing()).toStrictEqual([dune]);
    });

    it("keeps asking a core that failed while running the removal", async () => {
      const engine = await removedOffline();

      core.online = true;
      core.refusal = new Internal({
        message: "The server failed while running core/downloads:remove",
      });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(engine.getSnapshot().removalRefused).toBe(false);

      core.refusal = null;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(core.listing()).toStrictEqual([dune]);
      expect(names(root)).toStrictEqual([dune, STORE_FILE]);
    });

    it("stops asking a core that refused it for good, says so, and asks again at the next launch", async () => {
      const engine = await removedOffline();

      core.online = true;
      core.refusal = new Conflict({ message: "This session is on no device." });
      await vi.advanceTimersByTimeAsync(60_000);
      engine.setNetwork({ connected: true, wifi: true });
      core.lists([dune, arrival]);
      await vi.advanceTimersByTimeAsync(600_000);

      expect(core.calls).toStrictEqual([`remove:${arrival}`, `remove:${arrival}`]);
      expect(engine.getSnapshot().removalRefused).toBe(true);
      expect(names(root).filter((name) => name.startsWith("removal+"))).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);

      engine.dispose();
      core.refusal = null;
      const relaunched = launch();

      relaunched.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(core.calls).toStrictEqual([
        `remove:${arrival}`,
        `remove:${arrival}`,
        `remove:${arrival}`,
      ]);
      expect(relaunched.getSnapshot().removalRefused).toBe(false);
      expect(core.listing()).toStrictEqual([dune]);
      expect(names(root)).toStrictEqual([dune, STORE_FILE]);
    });
  });

  describe.each(["offline", "online"] as const)("killed while removing a download %s", (first) => {
    it.each([1, 2, 3, 4, 5, 6, 7, 8])(
      "finishes the removal after a kill at file change %i, and leaves the others",
      async (nth) => {
        keep([dune, arrival]);
        launch().dispose();
        writeFileSync(join(root, itemPath(arrival, "subtitle-en.vtt")), "WEBVTT");
        core.lists([dune, arrival]);
        const disk = new NodeDisk(root);
        const engine = launch(disk);

        core.online = first === "online";
        disk.killAt(nth);
        await engine.remove(arrival);
        await settle();

        // The removal's file changes: the rename that records it (1), the index save (2 to 4),
        // and deleting its three files (5 to 7); once the core acknowledged, its folder (8).
        const recorded = nth > 1;

        const removals = names(root).filter((name) => name.startsWith("removal+"));

        expect(names(root).includes(arrival)).toBe(!recorded);
        expect(removals).toHaveLength(recorded ? 1 : 0);
        expect(removals.flatMap((name) => names(join(root, name)))).toHaveLength(
          recorded ? Math.min(3, 8 - nth) : 0,
        );
        expect(core.calls).toStrictEqual(recorded ? [`remove:${arrival}`] : []);

        core.online = false;

        const offline = launch();

        const media = filesUnder("").filter(
          (path) => !path.startsWith(dune) && /\.(?:mp4|vtt)$/u.test(path),
        );

        expect(listed(offline)).toStrictEqual(
          recorded ? [`${dune}:ready`] : [`${dune}:ready`, `${arrival}:ready`],
        );
        expect(media).toStrictEqual(
          recorded
            ? []
            : [itemPath(arrival, "subtitle-en.vtt"), itemPath(arrival, videoFile("mp4"))],
        );
        offline.dispose();

        core.online = true;
        const online = launch();

        online.start();
        await settle();

        expect(filesUnder(dune)).toContain(videoFile("mp4"));
        expect(core.calls).not.toContain(`remove:${dune}`);

        expect(core.calls).toStrictEqual(
          recorded ? [`remove:${arrival}`, `remove:${arrival}`] : [],
        );

        if (recorded) {
          expect(listed(online)).toStrictEqual([`${dune}:ready`]);
          expect(core.listing()).toStrictEqual([dune]);
          expect(names(root)).toStrictEqual([dune, STORE_FILE]);
        } else {
          expect(listed(online)).toStrictEqual([`${dune}:ready`, `${arrival}:ready`]);
          expect(filesUnder(arrival)).toContain(videoFile("mp4"));
          expect(core.listing()).toStrictEqual([dune, arrival]);
        }
      },
    );
  });

  /** An engine over `root` downloading from `service`, on the network and started. */
  const relaunched = (
    service: ReadyMediaService,
    disk: NodeDisk = new NodeDisk(root),
  ): DownloadEngine => {
    const engine = launch(disk, service.url);

    engine.setNetwork({ connected: true, wifi: true });
    engine.start();

    return engine;
  };

  const videoOf = (id: FileId): Buffer => readFileSync(join(root, itemPath(id, videoFile("mp4"))));

  const partialPath = (): string => join(root, itemPath(dune, partialFile("mp4")));

  /** What a run on main or a kill left: `dune` downloading `container`, `received` bytes shown. */
  const keepDownloading = (container: "mp4" | "mov", received: number): void => {
    const store = [
      DownloadEvent.Added({ download: newDownload(dune), at: 1 }),
      DownloadEvent.Confirmed({ id: dune }),
      DownloadEvent.Delivering({
        id: dune,
        delivery: { ...delivery, container, sizeBytes: SIZE },
        revision: "r1",
        source: { quality: "standard", etag: '"v1"' },
        receivedBytes: 0,
      }),
      DownloadEvent.Received({ id: dune, bytes: received }),
    ].reduce(reduce, EMPTY_STORE);

    mkdirSync(join(root, dune), { recursive: true });
    writeFileSync(join(root, STORE_FILE), serializeStore(store));
  };

  /** `dune` with the first `kept` bytes of `video` saved by an earlier run. */
  const keptBefore = (kept: number): void => {
    keepDownloading("mp4", kept);

    if (kept > 0) writeFileSync(partialPath(), video.subarray(0, kept));
  };

  /** Whether the requests still open, after the bytes the partial file holds, reach the end. */
  const restInFlight = (service: ReadyMediaService, size: number = SIZE): boolean => {
    const open = service.requests
      .filter((request) => request.method === "GET" && request.ended === null)
      .flatMap((request) => {
        const range = /^bytes=(?<from>\d+)-(?<to>\d+)$/u.exec(request.range ?? "")?.groups;

        return range === undefined
          ? []
          : [{ from: Number(range["from"]), to: Number(range["to"]) }];
      });

    const saved = existsSync(partialPath()) ? statSync(partialPath()).size : 0;

    const reached = sortedBy(open, (left, right) => left.from - right.from).reduce(
      (cursor, range) => (range.from <= cursor ? Math.max(cursor, range.to + 1) : cursor),
      saved,
    );

    return reached >= size;
  };

  describe("going on with an interrupted transfer", () => {
    let media: ReadyMediaService | null = null;

    afterEach(() => {
      media?.close();
      media = null;
    });

    /** A media service serving `video`, and an engine downloading `dune` from it. */
    const downloading = async (
      disk: NodeDisk = new NodeDisk(root),
    ): Promise<{ readonly service: ReadyMediaService; readonly engine: DownloadEngine }> => {
      const service = await readyMediaService(video);

      media = service;
      core.serves = true;

      const engine = relaunched(service, disk);

      engine.add(newDownload(dune));

      return { service, engine };
    };

    /** A media service serving `video`, and `dune` with its first `kept` bytes saved by an earlier run. */
    const savedBefore = async (kept: number): Promise<ReadyMediaService> => {
      keepDownloading("mp4", kept);
      writeFileSync(partialPath(), video.subarray(0, kept));
      const service = await readyMediaService(video);

      media = service;
      core.serves = true;

      return service;
    };

    /** Kills a download partway, at byte `offset` of its first run, and answers what it kept. */
    const killedAt = async (
      offset: number,
    ): Promise<{ readonly service: ReadyMediaService; readonly after: number }> => {
      const disk = new NodeDisk(root);
      const { service, engine } = await downloading(disk);

      await service.holdAt(offset);
      kill(engine, disk);
      service.release();
      await settle(20);

      return { service, after: service.requests.length };
    };

    it("asks the server only for what a kill partway through the last piece left out, and ends with the whole file", async () => {
      const disk = new NodeDisk(root);
      const { service, engine: killed } = await downloading(disk);

      await service.holdAt(2 * PIECE_BYTES + 3 * 1024 ** 2);
      kill(killed, disk);
      service.release();
      await settle(20);

      const after = service.requests.length;
      const from = 2 * PIECE_BYTES - OVERLAP;

      expect(statSync(partialPath()).size).toBe(2 * PIECE_BYTES);
      expect(listed(launch())).toStrictEqual([`${dune}:queued`]);

      const engine = relaunched(service);

      await ready(engine);

      const asked = since(service, after);

      expect(asked.ranges[0]).toBe(`bytes=${String(from)}-${String(SIZE - 1)}`);
      expect(asked.bytes).toBe(SIZE - from);
      expect(videoOf(dune).equals(video)).toBe(true);
      expect(existsSync(partialPath())).toBe(false);
    });

    it("goes on after a kill partway through joining a piece", async () => {
      const disk = new NodeDisk(root);
      const { service, engine } = await downloading(disk);

      await service.holdAt(2 * PIECE_BYTES - 1);
      // The second piece lands; its third append is cut short by the kill.
      disk.killAt(3);
      service.release();
      await vi.waitFor(() => expect(disk.dead).toBe(true));
      engine.dispose();
      await settle(20);

      const kept = statSync(partialPath()).size;

      expect(kept).toBeGreaterThan(PIECE_BYTES);
      expect(kept).toBeLessThan(2 * PIECE_BYTES);

      const after = service.requests.length;
      const next = relaunched(service);

      await ready(next);

      expect(since(service, after).ranges[0]?.startsWith(`bytes=${String(kept - OVERLAP)}-`)).toBe(
        true,
      );
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it.each([
      [
        "the file's revision changed",
        (): void => {
          core.revision = "r2";
        },
      ],
      [
        "the person's download quality changed",
        (): void => {
          core.quality = "high";
        },
      ],
      ["the server's file changed", (): void => media?.serve(randomBytes(SIZE))],
    ] as const)("starts over from the first byte when %s", async (_change, change) => {
      const service = await savedBefore(PIECE_BYTES);

      change();
      await ready(relaunched(service));

      const asked = since(service, 0);

      expect(asked.ranges[0]).toBe(`bytes=0-${String(PIECE_BYTES - 1)}`);
      expect(asked.bytes).toBe(SIZE);
      expect(videoOf(dune).length).toBe(SIZE);
    });

    it("drops what it kept when the server's file changes between two pieces, and ends with the new file", async () => {
      const { service, engine } = await downloading();
      const changed = randomBytes(SIZE + 1_000);

      await service.holdAt(PIECE_BYTES + 1024);
      service.serve(changed);
      service.release();
      await ready(engine);

      expect(videoOf(dune).equals(changed)).toBe(true);
    });

    it("keeps none of the bytes of a download removed partway, and starts it over when added again", async () => {
      const { service, engine } = await downloading();

      await service.holdAt(PIECE_BYTES + 1024);
      const held = service.requests.at(-1);

      await engine.remove(dune);
      service.release();

      // The removal hangs up on the piece in flight, so the server never finishes sending it.
      await vi.waitFor(() => expect(held?.ended).not.toBeNull());
      expect(held?.ended).toBe("cut");
      await settle(20);

      expect(
        everythingUnder(root).filter((path) => /piece-|\.part$|video\./u.test(path)),
      ).toStrictEqual([]);

      const after = service.requests.length;

      engine.add(newDownload(dune));
      await ready(engine);

      expect(since(service, after).ranges[0]).toBe(`bytes=0-${String(PIECE_BYTES - 1)}`);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("keeps none of the bytes of a transfer a sign-out stopped, and starts over after signing in again", async () => {
      const { service, engine } = await downloading();

      await service.holdAt(PIECE_BYTES + 1024);
      await engine.signOut();
      engine.dispose();
      service.release();
      await settle(20);

      expect(
        everythingUnder(root).filter((path) => /piece-|\.part$|video\./u.test(path)),
      ).toStrictEqual([]);

      const after = service.requests.length;
      const back = relaunched(service);

      back.add(newDownload(dune));

      await ready(back);

      expect(since(service, after).ranges[0]).toBe(`bytes=0-${String(PIECE_BYTES - 1)}`);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("shows the bytes its partial file kept from the moment it lists a download a kill stopped", () => {
      keepDownloading("mp4", 52_000_000);
      writeFileSync(partialPath(), Buffer.alloc(33_500_000));

      expect(launch().getSnapshot().store.downloads[0]).toMatchObject({
        phase: "queued",
        receivedBytes: 33_500_000,
      });
    });

    it("deletes a partial file of the container the server no longer serves", async () => {
      keepDownloading("mov", 10_000_000);
      writeFileSync(join(root, itemPath(dune, partialFile("mov"))), Buffer.alloc(10_000_000));
      const service = await readyMediaService(video);

      media = service;
      core.serves = true;
      await ready(relaunched(service));

      expect(existsSync(join(root, itemPath(dune, partialFile("mov"))))).toBe(false);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("lands the whole file as the partial file by a rename when it starts out of the front", async () => {
      const disk = new NodeDisk(root);
      const service = await readyMediaService(video);

      media = service;
      core.serves = true;
      disk.capacity = SPACE_RESERVE_BYTES + SIZE + 2 * 1024 ** 2;

      const engine = launch(disk, service.url);

      engine.setNetwork({ connected: true, wifi: true });
      engine.setPresence("background");
      engine.start();
      engine.add(newDownload(dune));
      await ready(engine);

      expect(since(service, 0).ranges).toStrictEqual([`bytes=0-${String(SIZE - 1)}`]);
      expect(disk.peakBytes).toBeLessThan(SIZE + 1024 ** 2);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    /**
     * How the app leaves the front: a `glance` covers it (Control Center, a banner) and stops
     * there; a `leave` covers it and goes on to the background; or a kill leaves it to be
     * `relaunched into the background`.
     */
    const LEAVES = ["glance", "leave", "relaunched into the background"] as const;

    type Leave = (typeof LEAVES)[number];

    /** A file smaller than one piece. */
    const SMALL = 10 * 1024 ** 2 + 123;

    const grid = [
      ...[0, PIECE_BYTES, 2 * PIECE_BYTES].flatMap((kept) =>
        bands(SIZE, kept).flatMap((free) =>
          LEAVES.map((leave) => [SIZE, kept, free, leave, "a piece"] as const),
        ),
      ),
      ...bands(SMALL, 0).flatMap((free) =>
        LEAVES.map((leave) => [SMALL, 0, free, leave, "a piece"] as const),
      ),
      ...bands(SIZE, PIECE_BYTES).flatMap((free) =>
        (["glance", "leave"] as const).map((leave) => [SIZE, 0, free, leave, "a join"] as const),
      ),
    ];

    it.each(grid)(
      "out of the front, keeps a request in flight for all that is left wherever main's download would run, and a glance loses nothing (%i bytes, %i saved, %i free, %s, during %s)",
      async (size, kept, free, leave: Leave, during) => {
        keptBefore(kept);
        const disk = new NodeDisk(root);
        const service = await readyMediaService(video.subarray(0, size));

        media = service;
        core.serves = true;

        const relaunch = leave === "relaunched into the background";
        const reached = service.holdAt(during === "a join" ? 2 * PIECE_BYTES + 1024 : kept + 1024);
        const engine = launch(disk, service.url);

        const away = (): void => {
          engine.setPresence("inactive");

          if (leave === "leave") engine.setPresence("background");
        };

        if (during === "a piece") {
          leaveFree(disk, free);
        } else {
          // Inside the join of the second piece, with one piece saved.
          disk.afterAppend = () => {
            disk.afterAppend = null;
            leaveFree(disk, free);
            away();
          };
        }

        engine.setNetwork({ connected: true, wifi: true });

        if (relaunch) engine.setPresence("background");
        engine.start();

        const short = (): boolean => listed(engine)[0] === `${dune}:noSpace`;

        if (during === "a piece") {
          await vi.waitFor(() =>
            expect(short() || service.requests.some((request) => request.method === "GET")).toBe(
              true,
            ),
          );

          // Short of space at the start only where no way fits: in front, pieces; out of it,
          // the whole file.
          if (short()) {
            expect(free < (relaunch ? size - kept : piecesNeed(kept, size))).toBe(true);

            return;
          }

          if (!relaunch) {
            await reached;
            away();
          }
        } else {
          await vi.waitFor(() => expect(disk.afterAppend).toBeNull(), { timeout: 5_000 });
        }

        const saved = during === "a join" ? PIECE_BYTES : kept;
        const left = size - saved;
        const lossless = saved === 0 ? free >= left : free >= 2 * left;
        const inFlight = (): boolean => restInFlight(service, size);

        if (leave === "glance") {
          if (lossless) {
            await vi.waitFor(() => expect(inFlight()).toBe(true), { timeout: 3_000 });
          } else if (saved > 0) {
            await settle(20);

            expect(service.requests.filter((request) => request.ended === "cut")).toStrictEqual([]);
            expect(statSync(partialPath()).size).toBeGreaterThanOrEqual(saved);
          }

          return;
        }

        // Main saves nothing, so it runs wherever the whole file fits beside what is free and
        // saved; this rule asks no more out of the front, and one piece more after a start in front.
        const allowance = relaunch ? 0 : PIECE_BYTES;

        if (free + saved >= size + allowance) {
          await vi.waitFor(() => expect(inFlight()).toBe(true), { timeout: 3_000 });
        } else if (free + saved >= size) {
          await vi.waitFor(() => expect(short() || inFlight()).toBe(true), { timeout: 3_000 });
        }
      },
    );

    it("asks for the rest beside its saved bytes in one request when relaunched out of the front with room for it", async () => {
      const service = await savedBefore(PIECE_BYTES);
      const disk = new NodeDisk(root);

      leaveFree(disk, 2 * (SIZE - PIECE_BYTES) + 1024 ** 2);

      const engine = launch(disk, service.url);

      engine.setNetwork({ connected: true, wifi: true });
      engine.setPresence("background");
      engine.start();

      await vi.waitFor(() =>
        expect(since(service, 0).ranges).toStrictEqual([
          `bytes=${String(PIECE_BYTES - OVERLAP)}-${String(SIZE - 1)}`,
        ]),
      );
    });

    it("keeps its saved bytes through a glance when the rest beside its copy would not fit, and gives them up only in the background", async () => {
      const service = await savedBefore(PIECE_BYTES);
      const disk = new NodeDisk(root);

      leaveFree(disk, piecesNeed(PIECE_BYTES, SIZE) + 1024 ** 2);

      const engine = relaunched(service, disk);

      await service.holdAt(PIECE_BYTES + 1024);
      engine.setPresence("inactive");
      await settle(20);
      engine.setPresence("front");
      await settle(20);

      expect(since(service, 0).ranges).toHaveLength(1);
      expect(service.requests.filter((request) => request.ended === "cut")).toStrictEqual([]);
      expect(statSync(partialPath()).size).toBe(PIECE_BYTES);

      engine.setPresence("inactive");
      engine.setPresence("background");
      await vi.waitFor(() =>
        expect(since(service, 0).ranges.at(-1)).toBe(`bytes=0-${String(SIZE - 1)}`),
      );

      expect(existsSync(partialPath())).toBe(false);

      service.release();
      await ready(engine);

      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it.each([
      [
        "the rest beside its copy fits",
        4 * SIZE,
        `bytes=${String(2 * PIECE_BYTES)}-${String(SIZE - 1)}`,
      ],
      ["only the whole file fits", SIZE, `bytes=0-${String(SIZE - 1)}`],
    ] as const)(
      "asks at once as the app leaves while a piece joins, when %s",
      async (_room, free, range) => {
        const disk = new NodeDisk(root);
        const { engine } = await downloading(disk);
        let atLeave: ReadonlyArray<string> = [];

        disk.afterAppend = () => {
          disk.afterAppend = null;
          leaveFree(disk, free);
          engine.setPresence("inactive");
          engine.setPresence("background");
          atLeave = [...disk.ranges];
        };

        await ready(engine);

        expect(atLeave.at(-1)).toBe(range);
        expect(disk.ranges).toStrictEqual([
          `bytes=0-${String(PIECE_BYTES - 1)}`,
          `bytes=${String(PIECE_BYTES)}-${String(2 * PIECE_BYTES - 1)}`,
          range,
        ]);
        expect(videoOf(dune).equals(video)).toBe(true);
      },
    );

    it("asks for the rest as the app leaves in the last minute of its ticket", async () => {
      core.ticketMs = 59_000;
      const { service, engine } = await downloading();

      await service.holdAt(PIECE_BYTES + 1024);
      engine.setPresence("inactive");

      await vi.waitFor(() =>
        expect(since(service, 0).ranges.at(-1)).toBe(
          `bytes=${String(2 * PIECE_BYTES)}-${String(SIZE - 1)}`,
        ),
      );
    });

    it("checks the space for pieces when the app comes back before its first request out of the front", async () => {
      const disk = new NodeDisk(root);
      const service = await readyMediaService(video);

      media = service;
      core.serves = true;
      leaveFree(disk, SIZE + 1024 ** 2);

      const engine = launch(disk, service.url);
      let back = false;

      // Back in front once its start was checked out of the front, before it asks for a byte.
      engine.subscribe(() => {
        if (!back && listed(engine)[0] === `${dune}:downloading`) {
          back = true;
          engine.setPresence("front");
        }
      });
      engine.setNetwork({ connected: true, wifi: true });
      engine.setPresence("background");
      engine.start();
      engine.add(newDownload(dune));
      await vi.waitFor(() => expect(listed(engine)).toStrictEqual([`${dune}:noSpace`]));

      expect(back).toBe(true);
      expect(since(service, 0).ranges).toStrictEqual([]);
    });

    it("gives up the first piece for the whole file in one request when it leaves with nothing saved", async () => {
      const disk = new NodeDisk(root);
      const { service, engine } = await downloading(disk);

      await service.holdAt(1024);
      const first = service.requests.at(-1);

      // Room for the file once, not for the rest beside its copy.
      leaveFree(disk, SIZE + 1024 ** 2);
      engine.setPresence("background");
      await vi.waitFor(() => expect(first?.ended).toBe("cut"));

      expect(since(service, 0).ranges.at(-1)).toBe(`bytes=0-${String(SIZE - 1)}`);

      service.release();
      await ready(engine);

      expect(disk.peakBytes).toBeLessThan(SIZE + 2 * 1024 ** 2);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("gives up the saved bytes for the whole file when it leaves without room for the rest beside its copy", async () => {
      keptBefore(PIECE_BYTES);
      const disk = new NodeDisk(root);
      const service = await readyMediaService(video);

      media = service;
      core.serves = true;
      leaveFree(disk, piecesNeed(PIECE_BYTES, SIZE) + 1024 ** 2);

      const engine = relaunched(service, disk);

      await service.holdAt(PIECE_BYTES + 1024);
      engine.setPresence("background");
      await vi.waitFor(() =>
        expect(since(service, 0).ranges.at(-1)).toBe(`bytes=0-${String(SIZE - 1)}`),
      );

      expect(existsSync(partialPath())).toBe(false);

      service.release();
      await ready(engine);

      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("gives up the saved bytes for the whole file when relaunched out of the front without room for the rest beside its copy", async () => {
      const service = await savedBefore(PIECE_BYTES);
      const disk = new NodeDisk(root);

      leaveFree(disk, SIZE - PIECE_BYTES + 1024 ** 2);

      const engine = launch(disk, service.url);

      engine.setNetwork({ connected: true, wifi: true });
      engine.setPresence("background");
      engine.start();
      await ready(engine);

      expect(since(service, 0).ranges).toStrictEqual([`bytes=0-${String(SIZE - 1)}`]);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it.each([0, PIECE_BYTES])(
      "names the free space that lets Retry go on (%i saved)",
      async (kept) => {
        keptBefore(kept);
        const disk = new NodeDisk(root);
        const service = await readyMediaService(video);

        media = service;
        core.serves = true;
        leaveFree(disk, SIZE - kept);

        const engine = relaunched(service, disk);

        await vi.waitFor(() => expect(listed(engine)).toStrictEqual([`${dune}:noSpace`]));

        const [stopped] = engine.getSnapshot().store.downloads;
        const asked = stopped === undefined ? 0 : spaceToFree(stopped, disk.freeBytes());

        expect(asked).toBeGreaterThan(0);

        // 64 KiB short of it is still short (the index's own few bytes move with each save);
        // all of it lets Retry go on.
        disk.capacity += asked - 64 * 1024;
        engine.retry(dune);
        await vi.waitFor(() => expect(listed(engine)).toStrictEqual([`${dune}:noSpace`]));

        disk.capacity += 64 * 1024;
        engine.retry(dune);
        await ready(engine);

        expect(videoOf(dune).equals(video)).toBe(true);
      },
    );

    it("shows no bytes for a download that expires partway, then or after a relaunch", async () => {
      const { service, engine } = await downloading();

      await service.holdAt(PIECE_BYTES + 1024);
      core.states([{ item: { kind: "file", id: dune }, state: "expired", because: "access" }]);
      await vi.waitFor(() => expect(listed(engine)).toStrictEqual([`${dune}:expired`]));
      service.release();
      await settle(20);

      expect(engine.getSnapshot().store.downloads[0]?.receivedBytes).toBe(0);

      engine.dispose();

      expect(launch().getSnapshot().store.downloads[0]?.receivedBytes).toBe(0);
    });

    it("says it needs more space before asking for a byte when even pieces would not fit", async () => {
      const disk = new NodeDisk(root);

      disk.capacity = SPACE_RESERVE_BYTES + SIZE + PIECE_BYTES / 2;

      const { service, engine } = await downloading(disk);

      await vi.waitFor(() => expect(listed(engine)).toStrictEqual([`${dune}:noSpace`]));

      expect(since(service, 0).ranges).toStrictEqual([]);
    });

    it("takes the whole file from a server that answers without the range", async () => {
      const service = await savedBefore(PIECE_BYTES);

      service.ignoreRanges();
      await ready(relaunched(service));

      const asked = since(service, 0);

      expect(asked.ranges).toStrictEqual([
        `bytes=${String(PIECE_BYTES - OVERLAP)}-${String(2 * PIECE_BYTES - 1)}`,
      ]);
      expect(asked.bytes).toBe(SIZE);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("goes on from a partial file a crash cut short", async () => {
      const { service, after } = await killedAt(2 * PIECE_BYTES + 1024);
      const cut = PIECE_BYTES + 5_000_000;

      truncateSync(partialPath(), cut);
      await ready(relaunched(service));

      const asked = since(service, after);

      expect(asked.ranges[0]?.startsWith(`bytes=${String(cut - OVERLAP)}-`)).toBe(true);
      expect(asked.bytes).toBe(SIZE - cut + OVERLAP);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it.each([
      [
        "whose last bytes differ from the server's",
        1,
        (path: string) => {
          const descriptor = openSync(path, "r+");

          writeSync(descriptor, Buffer.from("garbage!"), 0, 8, statSync(path).size - 100);
          closeSync(descriptor);
        },
      ],
      [
        "one byte longer than the file",
        0,
        (path: string) => appendFileSync(path, Buffer.alloc(SIZE + 1 - statSync(path).size)),
      ],
    ] as const)("starts over from a partial file %s", async (_how, restart, corrupt) => {
      const service = await savedBefore(2 * PIECE_BYTES);

      corrupt(partialPath());
      await ready(relaunched(service));

      expect(since(service, 0).ranges[restart]).toBe(`bytes=0-${String(PIECE_BYTES - 1)}`);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("asks for the rest of the file in one request once the app leaves the front with bytes saved", async () => {
      const { service, engine } = await downloading();

      await service.holdAt(PIECE_BYTES + 1024);
      engine.setPresence("background");

      // The rest is asked for while the second piece is still in flight.
      await vi.waitFor(() => expect(since(service, 0).ranges).toHaveLength(3));
      service.release();
      await ready(engine);

      expect(since(service, 0).ranges).toStrictEqual([
        `bytes=0-${String(PIECE_BYTES - 1)}`,
        `bytes=${String(PIECE_BYTES)}-${String(2 * PIECE_BYTES - 1)}`,
        `bytes=${String(2 * PIECE_BYTES)}-${String(SIZE - 1)}`,
      ]);
      expect(videoOf(dune).equals(video)).toBe(true);
    });

    it("goes on from the bytes kept after a Wi-Fi Only pause outlasting its ticket", async () => {
      core.ticketMs = 30_000;
      const { service, engine } = await downloading();

      engine.setSettings({ wifiOnly: true });
      await service.holdAt(PIECE_BYTES + 1024 ** 2);
      await vi.waitFor(() =>
        expect(engine.getSnapshot().store.downloads[0]?.receivedBytes).toBeGreaterThan(PIECE_BYTES),
      );
      engine.setNetwork({ connected: true, wifi: false });
      await vi.waitFor(() => expect(listed(engine)).toStrictEqual([`${dune}:waitingForWifi`]));
      await vi.waitFor(() =>
        expect(engine.getSnapshot().store.downloads[0]?.receivedBytes).toBe(PIECE_BYTES),
      );
      service.release();

      const after = service.requests.length;
      const tickets = new Set(service.requests.map((request) => request.ticket));

      engine.setNetwork({ connected: true, wifi: true });
      await ready(engine);

      const resumed = service.requests.slice(after);

      expect(resumed[1]?.range).toBe(
        `bytes=${String(PIECE_BYTES - OVERLAP)}-${String(2 * PIECE_BYTES - 1)}`,
      );
      expect(resumed.some((request) => tickets.has(request.ticket))).toBe(false);
      expect(videoOf(dune).equals(video)).toBe(true);
    });
  });

  describe("backups and signing out", () => {
    const server = "http://media.test";

    /** The folder of `userId`'s downloads in `downloads/`, as `<server>/<person>`. */
    const personOf = (userId: string): string =>
      accountFolder(server, userId).slice(DOWNLOADS_FOLDER.length + 1);

    const ana = personOf("ana");
    const ben = personOf("ben");

    let downloads = "";
    let anaCore = new FakeCore();
    let benCore = new FakeCore();

    beforeEach(() => {
      downloads = join(root, DOWNLOADS_FOLDER);
      anaCore = new FakeCore();
      benCore = new FakeCore();
    });

    const folderOf = (person: string): string => join(downloads, ...person.split("/"));

    /** What an earlier run left in `person`'s folder: `ids` ready to play, and a subtitle of each. */
    const keepFor = (person: string, ids: ReadonlyArray<FileId>): void => {
      keep(ids, folderOf(person));

      for (const id of ids)
        writeFileSync(join(folderOf(person), itemPath(id, "subtitle-en.vtt")), "WEBVTT");
    };

    const run = (person: string, onCore: FakeCore, disk: DownloadDisk): DownloadEngine => {
      const engine = new DownloadEngine(onCore, {
        disk,
        mediaUrl: server,
        settings: { wifiOnly: false },
      });

      launched.push(engine);

      return engine;
    };

    /** A launch: prepares `downloads/`, then runs the engine of whoever is signed in, started. */
    const relaunch = async (
      signedIn: "nobody" | "ana" | "ben",
      folders = new NodeRoot(downloads),
    ): Promise<{ readonly folders: NodeRoot; readonly engine: DownloadEngine | null }> => {
      prepareDownloads(folders);

      if (signedIn === "nobody") return { folders, engine: null };

      const engine =
        signedIn === "ana"
          ? run(ana, anaCore, folders.disk(ana))
          : run(ben, benCore, folders.disk(ben));

      engine.setNetwork({ connected: true, wifi: true });
      engine.start();
      await settle();

      return { folders, engine };
    };

    /** The media files in `person`'s folder, recorded removals included. */
    const mediaOf = (person: string): ReadonlyArray<string> =>
      readdirSync(folderOf(person), { recursive: true, encoding: "utf8" })
        .filter((path) => /\.(?:mp4|vtt)$/u.test(path))
        .toSorted();

    /** What records an unfinished removal or sign-out in `person`'s folder. */
    const recordsOf = (person: string): ReadonlyArray<string> =>
      names(folderOf(person)).filter((name) => /^(?:removal|signed-out)\+/u.test(name));

    /** Ben's downloads, untouched: his \`stranger\` lists, plays from its file, and the core still counts it. */
    const expectBenUntouched = (engine: DownloadEngine | null): void => {
      expect(mediaOf(ben)).toStrictEqual([
        itemPath(stranger, "subtitle-en.vtt"),
        itemPath(stranger, videoFile("mp4")),
      ]);
      expect(benCore.calls.filter((call) => call.startsWith("remove:"))).toStrictEqual([]);
      expect(benCore.listing()).toStrictEqual([stranger]);

      if (engine !== null) expect(listed(engine)).toStrictEqual([`${stranger}:ready`]);
    };

    it("excludes every file of every download from backup, kept before the update or written after, through a removal's rename", async () => {
      keepFor(ana, [dune, arrival]);
      keepFor(ben, [stranger]);
      const folders = new NodeRoot(downloads);

      expect(
        everythingUnder(downloads).filter((path) => folders.flags.excluded(path)),
      ).toStrictEqual([]);

      anaCore.serves = true;
      anaCore.lists([dune, arrival]);
      const { engine } = await relaunch("ana", folders);

      engine?.add(newDownload(asMediaFileId("file-heat")));
      engine?.played(dune, 60_000, 9_960_000, viewing);
      await engine?.remove(arrival);
      await settle();

      const paths = everythingUnder(downloads);

      expect(paths.some((path) => path.endsWith(RECORD_FILE))).toBe(true);
      expect(paths.some((path) => path.includes("file-heat"))).toBe(true);
      expect(paths.filter((path) => !folders.flags.excluded(path))).toStrictEqual([]);
    });

    it("removes a person's downloads at sign-out, from this iPhone and from the core's count, and leaves another person's", async () => {
      keepFor(ana, [dune, arrival]);
      keepFor(ben, [stranger]);
      anaCore.lists([dune, arrival]);
      benCore.lists([stranger]);
      const { engine } = await relaunch("ana");

      await engine?.signOut();
      engine?.dispose();
      await relaunch("nobody");

      expect(mediaOf(ana)).toStrictEqual([]);
      expect(recordsOf(ana)).toStrictEqual([]);
      expect(anaCore.listing()).toStrictEqual([]);

      const back = await relaunch("ana");

      expect(back.engine === null ? null : listed(back.engine)).toStrictEqual([]);
      expectBenUntouched((await relaunch("ben")).engine);
    });

    it.each(["out of reach", "not confirmed"] as const)(
      "removes the files at a sign-out while the core is %s, and tells it once the person signs in again",
      async (offline) => {
        keepFor(ana, [dune, arrival]);
        keepFor(ben, [stranger]);
        anaCore.lists([dune, arrival]);
        benCore.lists([stranger]);
        anaCore.online = false;
        const folders = new NodeRoot(downloads);
        const engine = run(ana, anaCore, folders.disk(ana));

        engine.setNetwork({ connected: true, wifi: true });

        if (offline === "out of reach") engine.start();
        await settle();
        await engine.signOut();
        engine.dispose();
        await relaunch("nobody");

        expect(mediaOf(ana)).toStrictEqual([]);
        expect(recordsOf(ana).filter((name) => name.startsWith("signed-out+"))).toStrictEqual([]);
        expect(recordsOf(ana)).toHaveLength(2);
        expect(anaCore.listing()).toStrictEqual([dune, arrival]);

        anaCore.online = true;
        expectBenUntouched((await relaunch("ben")).engine);
        expect(anaCore.listing()).toStrictEqual([dune, arrival]);

        await relaunch("ana");

        expect(anaCore.listing()).toStrictEqual([]);
        expect(recordsOf(ana)).toStrictEqual([]);
        expect(mediaOf(ana)).toStrictEqual([]);
      },
    );

    it("keeps a download added after a sign-out it could not finish", async () => {
      keepFor(ana, [dune]);
      markSignedOut(new NodeDisk(folderOf(ana)), 5);
      writeFileSync(
        join(folderOf(ana), STORE_FILE),
        serializeStore(
          [
            DownloadEvent.Added({ download: newDownload(dune), at: 1 }),
            DownloadEvent.Added({ download: newDownload(arrival), at: 10 }),
          ].reduce(reduce, EMPTY_STORE),
        ),
      );
      const { engine } = await relaunch("ana");

      expect(engine?.getSnapshot().store.downloads.map((download) => download.id)).toStrictEqual([
        arrival,
      ]);
      expect(mediaOf(ana)).toStrictEqual([]);
      expect(recordsOf(ana)).toStrictEqual([]);
    });

    it("keeps a download added after an unfinished sign-out stamped ahead of the phone's clock", async () => {
      keepFor(ana, [dune]);
      markSignedOut(new NodeDisk(folderOf(ana)), Date.now() + 86_400_000);
      const folders = new NodeRoot(downloads);

      folders.disk(ana).failRenames();
      const { engine } = await relaunch("ana", folders);

      expect(recordsOf(ana)).toHaveLength(1);

      engine?.add(newDownload(arrival));
      engine?.dispose();
      const back = await relaunch("ana", new NodeRoot(downloads, folders.flags));

      expect(
        back.engine?.getSnapshot().store.downloads.map((download) => download.id),
      ).toStrictEqual([arrival]);
      expect(mediaOf(ana)).toStrictEqual([]);
      expect(recordsOf(ana)).toStrictEqual([]);
      expect(anaCore.calls).toContain(`remove:${dune}`);
      expect(anaCore.calls).not.toContain(`remove:${arrival}`);
    });

    // Each sweep ends with a run whose sign-out outlives the kill: 21 file changes online, 19 offline.
    describe.each([
      ["online", 22],
      ["offline", 20],
    ] as const)("killed while signing out %s", (reach, runs) => {
      it.each(Array.from({ length: runs }, (_, index) => index + 1))(
        "removes the person's downloads and no one else's after a kill at file change %i",
        async (nth) => {
          keepFor(ana, [dune, arrival]);
          keepFor(ben, [stranger]);
          anaCore.lists([dune, arrival]);
          benCore.lists([stranger]);
          const { folders, engine } = await relaunch("ana");

          anaCore.online = reach === "online";
          const disk = folders.disk(ana);

          disk.killAt(nth);
          await engine?.signOut();

          // The server's sign-out runs only when the app lives past the engine's part.
          const signedOut = !disk.dead;

          engine?.dispose();

          if (signedOut) prepareDownloads(folders);

          const flags = folders.flags;

          anaCore.online = true;

          if (nth === 1) {
            // Killed while recording the sign-out: nothing of it landed, and Ana is still signed in.
            const back = await relaunch("ana", new NodeRoot(downloads, flags));

            expect(back.engine === null ? null : listed(back.engine)).toStrictEqual([
              `${dune}:ready`,
              `${arrival}:ready`,
            ]);
            expect(anaCore.listing()).toStrictEqual([dune, arrival]);
            expectBenUntouched((await relaunch("ben", new NodeRoot(downloads, flags))).engine);

            return;
          }

          if (signedOut) {
            await relaunch("nobody", new NodeRoot(downloads, flags));

            expect(mediaOf(ana)).toStrictEqual([]);
            expectBenUntouched((await relaunch("ben", new NodeRoot(downloads, flags))).engine);
            expect(mediaOf(ana)).toStrictEqual([]);
          }

          const back = await relaunch("ana", new NodeRoot(downloads, flags));

          expect(back.engine === null ? null : listed(back.engine)).toStrictEqual([]);
          expect(mediaOf(ana)).toStrictEqual([]);
          expect(recordsOf(ana)).toStrictEqual([]);
          expect(anaCore.listing()).toStrictEqual([]);
          expectBenUntouched((await relaunch("ben", new NodeRoot(downloads, flags))).engine);
        },
      );
    });
  });
});
