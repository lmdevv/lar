import { Brand, Option } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { EpisodeId, TitleId } from "@lar-media/movies-core/catalog";
import {
  DownloadEvent,
  EMPTY_STORE,
  IndexText,
  downloadedSeason,
  downloadFor,
  downloadOfItem,
  downloadsOf,
  factsOf,
  headingOf,
  keptLine,
  keptPlaybackOf,
  lineOf,
  mayTransfer,
  nameOf,
  nextToRun,
  PIECE_BYTES,
  Plan,
  SPACE_RESERVE_BYTES,
  parseIndex,
  planOf,
  pictureOf,
  planSync,
  readyDownloadOf,
  reduce,
  serializeRecord,
  serializeStore,
  spaceShortfall,
  statusOf,
  summaryOf,
} from "./model";
import type {
  CoreStart,
  Delivery,
  DownloadStore,
  FileId,
  KeptPlayback,
  NewDownload,
} from "./model";

const asFileId = Brand.nominal<FileId>();

const asTitleId = Brand.nominal<TitleId>();

const asEpisodeId = Brand.nominal<EpisodeId>();

const duneFile = asFileId("file-dune");

const episodeFile = asFileId("file-severance-203");

const movie: NewDownload = {
  id: duneFile,
  titleId: asTitleId("title-dune"),
  episodeId: null,
  titleName: "Dune: Part Two",
  runtimeMs: 9_960_000,
  artwork: "/artwork/backdrop-dune?ticket=t",
};

const show: NewDownload = {
  id: episodeFile,
  titleId: asTitleId("title-severance"),
  episodeId: asEpisodeId("episode-3"),
  titleName: "Severance",
  runtimeMs: 3_000_000,
  artwork: "/artwork/backdrop-severance?ticket=t",
};

/** What `movies.play.start` answers for the episode's file. */
const start: Pick<CoreStart, "episode" | "file" | "resumePositionMs"> = {
  episode: {
    id: asEpisodeId("episode-3"),
    titleId: asTitleId("title-severance"),
    seasonId: Brand.nominal<NonNullable<CoreStart["episode"]>["seasonId"]>()("season-2"),
    seasonNumber: 2,
    episodeNumber: 3,
    name: "Who Is Alive?",
    overview: null,
    airDate: null,
    runtimeMs: 3_180_000,
    still: "/artwork/still-203?ticket=t",
    rating: null,
    externalIds: { tmdb: null, imdb: null, tvdb: null },
    available: true,
    progress: null,
  },
  file: {
    id: episodeFile,
    titleId: asTitleId("title-severance"),
    episodeId: asEpisodeId("episode-3"),
    versionName: null,
    sizeBytes: 2_000_000_000,
    probe: {
      container: "mkv",
      durationMs: 3_180_000,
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
};

const playback: KeptPlayback = Option.getOrThrow(keptPlaybackOf(start));

const delivery: Delivery = {
  sizeBytes: 842_000_000,
  container: "mp4",
  durationMs: 3_180_000,
  videoCodec: "h264",
  width: 1280,
  height: 720,
  audio: { streamIndex: 1, codec: "aac", channels: 2 },
  subtitles: [],
};

const run = (...events: ReadonlyArray<DownloadEvent>): DownloadStore =>
  events.reduce(reduce, EMPTY_STORE);

const source = { quality: "standard", etag: '"e1"' };

const delivering = (id: FileId, revision = "r1", receivedBytes = 0) =>
  DownloadEvent.Delivering({ id, delivery, revision, source, receivedBytes });

const kept = (id: FileId, revision = "r1"): ReadonlyArray<DownloadEvent> => [
  DownloadEvent.Confirmed({ id }),
  delivering(id, revision),
  DownloadEvent.Finished({ id }),
];

/** When each viewing with progress in `store`'s queue started, in queue order. */
const viewingStartsOf = (store: DownloadStore) =>
  store.pendingProgress.map((entry) => entry.viewing?.startedAt);

describe("the download store", () => {
  it("queues each file once, oldest first", () => {
    const store = run(
      DownloadEvent.Added({ download: show, at: 2 }),
      DownloadEvent.Added({ download: movie, at: 1 }),
      DownloadEvent.Added({ download: movie, at: 3 }),
    );

    expect(downloadsOf(store).map((download) => download.id)).toStrictEqual([
      duneFile,
      episodeFile,
    ]);
    expect(downloadFor(store, duneFile)?.added).toBe(false);
    expect(downloadFor(store, null)).toBeUndefined();
    expect(nextToRun(store)?.id).toBe(duneFile);
    expect(nextToRun(store, new Set([duneFile]))?.id).toBe(episodeFile);
  });

  it("finds a movie's or an episode's download in any version, a ready one first", () => {
    const remaster = asFileId("file-dune-remaster");

    const queued = run(
      DownloadEvent.Added({ download: movie, at: 1 }),
      DownloadEvent.Added({ download: { ...movie, id: remaster }, at: 2 }),
      DownloadEvent.Added({ download: show, at: 3 }),
    );

    expect(downloadOfItem(queued, movie.titleId, null)?.id).toBe(remaster);
    expect(downloadOfItem(queued, show.titleId, show.episodeId)?.id).toBe(episodeFile);
    expect(downloadOfItem(queued, show.titleId, asEpisodeId("episode-4"))).toBeUndefined();
    expect(downloadOfItem(queued, show.titleId, null)).toBeUndefined();
    expect(downloadOfItem(kept(duneFile).reduce(reduce, queued), movie.titleId, null)?.id).toBe(
      duneFile,
    );
  });

  it("finds only a download that is ready to play", () => {
    const queued = run(
      DownloadEvent.Added({ download: movie, at: 1 }),
      DownloadEvent.Added({ download: show, at: 2 }),
    );

    const ready = kept(duneFile).reduce(reduce, queued);

    expect(readyDownloadOf(queued, movie.titleId, null)).toBeUndefined();
    expect(readyDownloadOf(ready, movie.titleId, null)?.id).toBe(duneFile);
    expect(readyDownloadOf(ready, show.titleId, show.episodeId)).toBeUndefined();
  });

  it("offers only ready episodes in this season and never skips a gap offline", () => {
    const episode = start.episode ?? fail();

    const add = (number: number, version: string, seasonNumber = 2, titleId = show.titleId) => {
      const id = asFileId(version);
      const episodeId = asEpisodeId(`episode-${number}`);

      const described = Option.getOrThrow(
        keptPlaybackOf({
          ...start,
          file: { ...start.file, id, episodeId, titleId },
          episode: { ...episode, id: episodeId, titleId, seasonNumber, episodeNumber: number },
        }),
      );

      return [
        DownloadEvent.Added({ download: { ...show, id, titleId, episodeId }, at: 1 }),
        DownloadEvent.Described({ id, playback: described }),
      ];
    };

    const store = run(
      ...add(5, "five"),
      ...kept(asFileId("five")),
      ...add(3, "three"),
      ...kept(asFileId("three")),
      ...add(3, "another"),
      ...kept(asFileId("another")),
      ...add(4, "other-season", 1),
      ...kept(asFileId("other-season")),
      ...add(4, "other-show", 2, asTitleId("other")),
      ...kept(asFileId("other-show")),
      ...add(4, "four"),
    );

    const current = downloadFor(store, "three") ?? fail();
    const gap = downloadedSeason(store, current);
    expect(gap.episodes.map((row) => row.episodeNumber)).toStrictEqual([3, 5]);
    expect(gap.next).toBeNull();

    const ready = kept(asFileId("four")).reduce(reduce, store);
    expect(downloadedSeason(ready, current).next?.id).toBe("episode-4");
  });

  it("names an episode once its playback is described", () => {
    const added = run(DownloadEvent.Added({ download: show, at: 1 }));
    const [before] = downloadsOf(added);

    expect(before === undefined ? null : [headingOf(before), lineOf(before)]).toStrictEqual([
      "Severance",
      "Queued",
    ]);

    const described = reduce(added, DownloadEvent.Described({ id: episodeFile, playback }));
    const [after] = downloadsOf(described);

    expect(
      after === undefined ? null : [nameOf(after), pictureOf(after), factsOf(after)],
    ).toStrictEqual(["Who Is Alive?", "/artwork/still-203?ticket=t", "Season 2, Episode 3 · 53m"]);
    expect(
      pictureOf(downloadsOf(run(DownloadEvent.Added({ download: movie, at: 1 })))[0] ?? fail()),
    ).toBe(movie.artwork);
  });

  it("walks a download through preparing, downloading, and ready", () => {
    const preparing = run(
      DownloadEvent.Added({ download: show, at: 1 }),
      DownloadEvent.Described({ id: episodeFile, playback }),
      DownloadEvent.Preparing({ id: episodeFile, progress: 0.34, estimatedBytes: 1_000_000_000 }),
    );

    const [prepared] = downloadsOf(preparing);

    expect(prepared === undefined ? null : lineOf(prepared)).toBe("Severance · Preparing · 34%");

    const downloading = [
      delivering(episodeFile),
      DownloadEvent.Received({ id: episodeFile, bytes: 538_880_000 }),
    ].reduce(reduce, preparing);

    const [partial] = downloadsOf(downloading);

    expect(partial === undefined ? null : statusOf(partial)).toBe("Downloading · 64%");
    expect(nextToRun(downloading)).toBeNull();

    const ready = reduce(downloading, DownloadEvent.Finished({ id: episodeFile }));
    const [done] = downloadsOf(ready);

    expect(
      done === undefined ? null : [headingOf(done), lineOf(done), keptLine(done), done.revision],
    ).toStrictEqual([
      "3. Who Is Alive?",
      "Severance · Ready to Play",
      "Downloaded · 720p · 842 MB",
      "r1",
    ]);
    expect(summaryOf(downloadsOf(ready))).toStrictEqual({
      items: "1 Item",
      size: "842 MB",
      bytes: 842_000_000,
    });
  });

  it("waits for Wi-Fi, is interrupted, and queues again on retry", () => {
    const waiting = run(
      DownloadEvent.Added({ download: movie, at: 1 }),
      DownloadEvent.Waiting({ id: duneFile, wifi: true }),
    );

    expect(downloadsOf(waiting).map(statusOf)).toStrictEqual(["Waiting for Wi-Fi"]);
    expect(nextToRun(waiting)?.id).toBe(duneFile);

    const interrupted = reduce(
      waiting,
      DownloadEvent.Interrupted({
        id: duneFile,
        error: "Your server is unavailable.",
      }),
    );

    expect(downloadsOf(interrupted).map(statusOf)).toStrictEqual(["Download interrupted"]);
    expect(nextToRun(interrupted)).toBeNull();
    expect(
      downloadsOf(reduce(interrupted, DownloadEvent.Retried({ id: duneFile }))).map(statusOf),
    ).toStrictEqual(["Queued"]);
  });

  it("starts a delivery from the bytes its partial file kept, with what they were served from", () => {
    const received = run(
      DownloadEvent.Added({ download: movie, at: 1 }),
      delivering(duneFile),
      DownloadEvent.Received({ id: duneFile, bytes: 100 }),
    );

    expect(reduce(received, delivering(duneFile)).downloads[0]?.receivedBytes).toBe(0);
    expect(reduce(received, delivering(duneFile, "r1", 60)).downloads[0]).toMatchObject({
      receivedBytes: 60,
      source,
    });

    const full = reduce(
      received,
      DownloadEvent.NoSpace({ id: duneFile, totalBytes: 500, keptBytes: 40 }),
    );

    expect([full.downloads[0]?.receivedBytes, full.downloads[0]?.totalBytes]).toStrictEqual([
      40, 500,
    ]);
  });

  it("expires a kept copy until access comes back, then downloads it again", () => {
    const expired = reduce(
      run(DownloadEvent.Added({ download: movie, at: 1 }), ...kept(duneFile)),
      DownloadEvent.Expired({ id: duneFile }),
    );

    const [shown] = downloadsOf(expired);

    expect(shown === undefined ? null : [statusOf(shown), shown.delivery]).toStrictEqual([
      "Expired",
      null,
    ]);
    expect(nextToRun(expired)).toBeNull();
    expect(
      reduce(expired, DownloadEvent.Waiting({ id: duneFile, wifi: false })).downloads[0]?.phase,
    ).toBe("expired");

    const refreshed = reduce(expired, DownloadEvent.Refreshed({ id: duneFile }));

    expect(nextToRun(refreshed)?.id).toBe(duneFile);
    expect(refreshed.downloads[0]?.added).toBe(true);
  });

  it("queues the latest progress of each viewing of a file until the server took it", () => {
    const first = { startedAt: 5, fromPositionMs: 0, watchedMs: 1_000, utcOffsetMinutes: 60 };
    const second = { ...first, startedAt: 40, fromPositionMs: 3_000, watchedMs: 500 };

    const playedTo = (positionMs: number, at: number, viewing: typeof first) =>
      DownloadEvent.Played({ id: duneFile, positionMs, durationMs: 3_180_000, at, viewing });

    const played = run(
      DownloadEvent.Added({ download: movie, at: 1 }),
      ...kept(duneFile),
      playedTo(1_000, 10, first),
      playedTo(2_000, 20, { ...first, watchedMs: 2_000 }),
    );

    expect(played.pendingProgress).toStrictEqual([
      {
        fileId: duneFile,
        positionMs: 2_000,
        durationMs: 3_180_000,
        playedAt: 20,
        viewing: { ...first, watchedMs: 2_000 },
      },
    ]);
    expect(played.downloads[0]?.positionMs).toBe(2_000);

    const later = reduce(played, playedTo(3_000, 30, { ...first, watchedMs: 3_000 }));

    expect(
      reduce(later, DownloadEvent.ProgressSent({ sent: played.pendingProgress })).pendingProgress,
    ).toHaveLength(1);
    expect(
      reduce(played, DownloadEvent.ProgressSent({ sent: played.pendingProgress })).pendingProgress,
    ).toHaveLength(0);

    const rewatched = reduce(later, playedTo(3_500, 45, second));

    expect(viewingStartsOf(rewatched)).toStrictEqual([5, 40]);

    const newestSent = DownloadEvent.ProgressSent({ sent: rewatched.pendingProgress.slice(1) });

    expect(viewingStartsOf(reduce(rewatched, newestSent))).toStrictEqual([5]);
  });

  it("reads back progress saved without a viewing, and replaces it with the next play", () => {
    const store = run(DownloadEvent.Added({ download: movie, at: 1 }), ...kept(duneFile));

    const saved: DownloadStore = {
      downloads: store.downloads,
      pendingProgress: [
        { fileId: duneFile, positionMs: 1_000, durationMs: 3_180_000, playedAt: 10 },
      ],
    };

    expect(parseIndex(serializeStore(saved))).toStrictEqual(IndexText.AllRows({ store: saved }));

    const viewing = { startedAt: 20, fromPositionMs: 1_000, watchedMs: 500, utcOffsetMinutes: 0 };

    const played = reduce(
      saved,
      DownloadEvent.Played({
        id: duneFile,
        positionMs: 1_500,
        durationMs: 3_180_000,
        at: 21,
        viewing,
      }),
    );

    expect(played.pendingProgress.map((entry) => entry.viewing)).toStrictEqual([viewing]);
  });

  it("reads back what it wrote, and skips what it cannot read", () => {
    const store = run(
      DownloadEvent.Added({ download: show, at: 1 }),
      DownloadEvent.Described({ id: episodeFile, playback }),
    );

    expect(parseIndex(serializeStore(store))).toStrictEqual(IndexText.AllRows({ store }));
    expect(parseIndex("{")).toStrictEqual(IndexText.NotAnIndex());
    expect(parseIndex("")).toStrictEqual(IndexText.NotAnIndex());

    const older = { id: "profile-title-movie", profileId: "profile", phase: "ready" };

    const mixed = JSON.stringify({
      downloads: [older, ...store.downloads],
      pendingProgress: [{ profileId: "profile" }],
      whole: true,
    });

    expect(parseIndex(mixed)).toStrictEqual(IndexText.SomeRows({ store }));
  });

  it("reads main's rows, which mark no folder, as never given one", () => {
    const store = run(
      DownloadEvent.Added({ download: movie, at: 1 }),
      ...kept(duneFile),
      DownloadEvent.FoldersMade({ ids: [duneFile] }),
    );

    const row = store.downloads[0] ?? fail();
    const { hasFolder: _marked, ...mainRow } = row;

    expect(row.hasFolder).toBe(true);
    expect(parseIndex(JSON.stringify({ downloads: [mainRow], pendingProgress: [] }))).toStrictEqual(
      IndexText.AllRows({
        store: { downloads: [{ ...row, hasFolder: false }], pendingProgress: [] },
      }),
    );
  });

  it("writes a download's own copy as one whose folder was made", () => {
    const [row] = run(DownloadEvent.Added({ download: movie, at: 1 })).downloads;

    expect(row?.hasFolder).toBe(false);
    expect(JSON.parse(serializeRecord(row ?? fail()))).toMatchObject({ hasFolder: true });
  });
});

/** Holds nothing of any download but its row. */
const holdsNothing = (): boolean => false;

describe("following the core's list", () => {
  const store = run(
    DownloadEvent.Added({ download: movie, at: 1 }),
    ...kept(duneFile),
    DownloadEvent.Added({ download: show, at: 2 }),
    ...kept(episodeFile),
  );

  const both = new Set<string>([duneFile, episodeFile]);

  it("keeps what is available at the revision it holds", () => {
    expect(
      planSync(
        store,
        [
          { id: duneFile, state: "available", revision: "r1" },
          { id: episodeFile, state: "available", revision: "r1" },
        ],
        both,
        holdsNothing,
      ),
    ).toStrictEqual({ expire: [], refresh: [], drop: [], purge: [], forget: [] });
  });

  it("expires, drops, and downloads a new revision again", () => {
    expect(
      planSync(
        store,
        [
          { id: duneFile, state: "expired" },
          { id: episodeFile, state: "available", revision: "r2" },
        ],
        both,
        holdsNothing,
      ),
    ).toStrictEqual({
      expire: [duneFile],
      refresh: [episodeFile],
      drop: [],
      purge: [],
      forget: [],
    });

    expect(
      planSync(
        store,
        [
          { id: duneFile, state: "gone" },
          { id: episodeFile, state: "available", revision: "r1" },
        ],
        both,
        holdsNothing,
      ).drop,
    ).toStrictEqual([duneFile]);
  });

  it("brings an expired download back once access returns", () => {
    const expired = reduce(store, DownloadEvent.Expired({ id: duneFile }));

    expect(
      planSync(expired, [{ id: duneFile, state: "expired" }], both, holdsNothing).expire,
    ).toStrictEqual([]);
    expect(
      planSync(expired, [{ id: duneFile, state: "available", revision: "r1" }], both, holdsNothing)
        .refresh,
    ).toStrictEqual([duneFile]);
  });

  it("purges only what the core had taken and no longer lists, and forgets what it holds nothing of", () => {
    const stranger = asFileId("file-unknown");

    const withNew = reduce(
      reduce(
        store,
        DownloadEvent.Added({ download: { ...movie, id: asFileId("file-new") }, at: 3 }),
      ),
      DownloadEvent.Confirmed({ id: "file-new" }),
    );

    expect(
      planSync(withNew, [{ id: stranger, state: "available", revision: "r1" }], both, holdsNothing),
    ).toStrictEqual({
      expire: [],
      refresh: [],
      drop: [],
      purge: [duneFile, episodeFile],
      forget: [stranger],
    });
  });
});

describe("forgetting what the core lists", () => {
  const ids = [duneFile, episodeFile, asFileId("file-unknown"), asFileId("file-other")];

  const listing = fc.array(
    fc.oneof(
      fc.record({
        id: fc.constantFrom(...ids),
        state: fc.constant("available" as const),
        revision: fc.constantFrom("r1", "r2"),
      }),
      fc.record({
        id: fc.constantFrom(...ids),
        state: fc.constantFrom("expired" as const, "gone" as const),
      }),
    ),
  );

  const stores = fc
    .subarray([
      [DownloadEvent.Added({ download: movie, at: 1 }), ...kept(duneFile)],
      [
        DownloadEvent.Added({ download: show, at: 2 }),
        DownloadEvent.Confirmed({ id: episodeFile }),
      ],
    ])
    .map((parts) => run(...parts.flat()));

  it("forgets only listed downloads this iPhone holds nothing of, and nothing unlisted", () => {
    fc.assert(
      fc.property(
        stores,
        listing,
        fc.subarray(ids),
        fc.subarray(ids),
        (store, listed, before, heldIds) => {
          const addedBefore = new Set<string>(before);
          const held = new Set<string>(heldIds);
          const inStore = new Set<string>(store.downloads.map((download) => download.id));
          const plan = planSync(store, listed, addedBefore, (id) => held.has(id));

          expect(plan.forget).toStrictEqual(
            listed.flatMap((entry) =>
              inStore.has(entry.id) || held.has(entry.id) ? [] : [entry.id],
            ),
          );
          expect({ ...plan, forget: [] }).toStrictEqual({
            ...planSync(store, listed, addedBefore, holdsNothing),
            forget: [],
          });
          expect(planSync(store, listed, addedBefore, null).forget).toStrictEqual([]);
        },
      ),
    );
  });
});

describe("transfers and space", () => {
  it("transfers on Wi-Fi, and on mobile data only without Wi-Fi Only", () => {
    expect(mayTransfer({ connected: true, wifi: true }, true)).toBe(true);
    expect(mayTransfer({ connected: true, wifi: false }, true)).toBe(false);
    expect(mayTransfer({ connected: true, wifi: false }, false)).toBe(true);
    expect(mayTransfer({ connected: false, wifi: false }, false)).toBe(false);
  });

  it("asks to free what a download needs beyond the free space and the reserve", () => {
    expect(spaceShortfall(1_000_000_000, 10_000_000_000)).toBe(0);
    expect(spaceShortfall(1_000_000_000, 300_000_000)).toBe(1_200_000_000);
  });
});

function fail(): never {
  throw new Error("The store has no download");
}

const tagOf = (plan: Plan): string =>
  Plan.$match(plan, {
    Pieces: () => "Pieces",
    Rest: () => "Rest",
    Whole: () => "Whole",
    Short: () => "Short",
  });

describe("how a download goes on (planOf)", () => {
  const size = 4 * PIECE_BYTES;
  const saved = PIECE_BYTES;
  const left = size - saved;

  const planned = (free: number, presence: "front" | "inactive" | "background"): string =>
    tagOf(planOf(saved, size, SPACE_RESERVE_BYTES + free, presence));

  it.each([
    ["inactive", 2 * left - 1, "Pieces"],
    ["inactive", 2 * left, "Rest"],
    ["background", 2 * left - 1, "Whole"],
    ["background", 2 * left, "Rest"],
    ["background", size - saved - 1, "Short"],
    ["background", size - saved, "Whole"],
    ["front", left + PIECE_BYTES - 1, "Short"],
    ["front", left + PIECE_BYTES, "Pieces"],
  ] as const)("covered %s with %i free beside the reserve: %s", (presence, free, plan) => {
    expect(planned(free, presence)).toBe(plan);
  });

  it.each([
    ["front", size - 1, "Short"],
    ["front", size + PIECE_BYTES, "Pieces"],
    ["inactive", size - 1, "Pieces"],
    ["inactive", size, "Whole"],
    ["background", size - 1, "Short"],
    ["background", size, "Whole"],
  ] as const)("with nothing saved, %s with %i free: %s", (presence, free, plan) => {
    expect(tagOf(planOf(0, size, SPACE_RESERVE_BYTES + free, presence))).toBe(plan);
  });

  it("takes a file smaller than a piece as one piece in front, renamed into place", () => {
    const small = PIECE_BYTES / 4;

    expect(planOf(0, small, SPACE_RESERVE_BYTES + small, "front")).toStrictEqual(Plan.Pieces());
    expect(planOf(0, small, SPACE_RESERVE_BYTES + small - 1, "front")).toStrictEqual(Plan.Short());
    expect(planOf(0, small, SPACE_RESERVE_BYTES + small, "inactive")).toStrictEqual(Plan.Whole());
  });

  it("never gives up saved bytes while the app is only covered", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 * PIECE_BYTES }),
        fc.integer({ min: 1, max: 8 * PIECE_BYTES }),
        fc.integer({ min: 0, max: 20 * PIECE_BYTES }),
        (bytes, extra, free) => {
          expect(
            tagOf(planOf(bytes, bytes + extra, SPACE_RESERVE_BYTES + free, "inactive")),
          ).not.toBe("Whole");
        },
      ),
    );
  });
});
