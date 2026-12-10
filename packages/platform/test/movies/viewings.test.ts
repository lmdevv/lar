import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { FunctionReturnType } from "convex/server";
import { beforeAll, describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { eventually } from "../core/jobs/driver";
import { enroll } from "../devices";
import type { Member } from "../devices";
import { refusal } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import { finishJob, hasRows } from "./catalog";
import { episodeFile, scannedTitle } from "./scanned";
import { fileIn, scanInto, seasonOf, shelfOf, titleIn } from "./shelf";
import type { Shelf } from "./shelf";

const stack = coreStackFromEnvFile();

/** How far past the time its report spans the server lets a viewing's watched time go. */
const WATCHED_SLACK_MS = 5_000;

/** How far the server's clock runs ahead of a device's whose clock is an hour behind. */
const CLOCK_OFFSET_MS = 3_600_000;

/** A device clock an hour behind the server's. */
const deviceNow = (): number => Date.now() - CLOCK_OFFSET_MS;

type Viewing = FunctionReturnType<typeof api.movies.history.viewings>["page"][number];

interface Start {
  readonly playbackId: string;
  readonly startedAt: number;
}

interface Played {
  readonly positionMs: number;
  readonly watchedMs: number;
  readonly session?: boolean;
}

const viewingsOf = async (who: Member): Promise<ReadonlyArray<Viewing>> =>
  (
    await who.signedIn.client.query(api.movies.history.viewings, {
      paginationOpts: { numItems: 200, cursor: null },
    })
  ).page;

/** `who`'s viewings of `fileId` that started at or after `since`, newest first. */
const viewingsSince = async (who: Member, fileId: Id<"mediaFiles">, since: number) =>
  (await viewingsOf(who)).filter((row) => row.fileId === fileId && row.startedAt >= since);

const startOf = (who: Member, titleId: Id<"titles">): Promise<Start> =>
  who.signedIn.client.mutation(api.movies.play.start, { titleId });

const reportOf =
  (who: Member, fileId: Id<"mediaFiles">, start: Start) =>
  ({ positionMs, watchedMs, session = false }: Played) =>
    who.signedIn.client.mutation(api.movies.play.report, {
      fileId,
      positionMs,
      durationMs: 600_000,
      event: "tick",
      playbackId: start.playbackId,
      startedAt: start.startedAt,
      viewing: { watchedMs, session, utcOffsetMinutes: 120 },
    });

describe.skipIf(stack === undefined)("movies viewing history", { timeout: 180_000 }, () => {
  let shelf: Shelf;

  beforeAll(async () => {
    if (stack === undefined) return;

    shelf = await shelfOf(stack, `view-${Math.random().toString(36).slice(2, 8)}`);
  }, 180_000);

  it("keep one row per start, its watched time never going down, whatever reports repeat or come late", async () => {
    const titleId = titleIn(shelf, "Sintel");
    const fileId = fileIn(shelf, "Sintel");
    const phone = await enroll(shelf.aiko.signedIn, "Phone");
    const start = await startOf(shelf.aiko, titleId);
    const report = reportOf(shelf.aiko, fileId, start);

    expect(await report({ positionMs: 30_000, watchedMs: 0 })).toEqual({
      applied: true,
      watched: false,
    });
    await report({ positionMs: 31_000, watchedMs: 1_000 });
    await report({ positionMs: 90_000, watchedMs: 2_000, session: true });
    await report({ positionMs: 90_000, watchedMs: 2_000 });
    await report({ positionMs: 31_500, watchedMs: 1_500 });

    const rows = await viewingsSince(shelf.aiko, fileId, start.startedAt);
    const lastAt = rows[0]?.lastAt ?? 0;

    expect(lastAt).toBeGreaterThanOrEqual(start.startedAt);
    expect(rows).toEqual([
      {
        titleId,
        episodeId: null,
        fileId,
        name: "Sintel",
        episode: null,
        startedAt: start.startedAt,
        lastAt,
        watchedMs: 2_000,
        fromPositionMs: 30_000,
        toPositionMs: 90_000,
        durationMs: 600_000,
        session: true,
        offline: false,
        deviceId: phone.deviceId,
        utcOffsetMinutes: 120,
      },
    ]);
  });

  it("keep a watched time within the wall time since its start", async () => {
    const titleId = titleIn(shelf, "Big Buck Bunny");
    const fileId = fileIn(shelf, "Big Buck Bunny");
    const start = await startOf(shelf.mateo, titleId);
    const report = reportOf(shelf.mateo, fileId, start);

    await report({ positionMs: 10_000, watchedMs: 3_600_000 });

    const [bounded] = await viewingsSince(shelf.mateo, fileId, start.startedAt);

    expect(bounded?.watchedMs).toBeLessThanOrEqual(Date.now() - start.startedAt + WATCHED_SLACK_MS);
    expect(bounded?.watchedMs).toBeGreaterThanOrEqual(WATCHED_SLACK_MS);

    await report({ positionMs: 11_000, watchedMs: 1_000 });

    const [kept] = await viewingsSince(shelf.mateo, fileId, start.startedAt);

    expect(kept?.watchedMs).toBe(bounded?.watchedMs);
    expect(kept?.toPositionMs).toBe(10_000);
  });

  it("make a rewatch a second row, and leave a newer start's row and progress to it", async () => {
    const titleId = titleIn(shelf, "Unrated Short");
    const fileId = fileIn(shelf, "Unrated Short");
    const older = await startOf(shelf.owner, titleId);

    // Two starts of one title begin at different times; a millisecond apart is enough.
    await sleep(5);

    const newer = await startOf(shelf.owner, titleId);

    expect(
      await reportOf(shelf.owner, fileId, newer)({ positionMs: 40_000, watchedMs: 0 }),
    ).toEqual({ applied: true, watched: false });
    expect(
      await reportOf(shelf.owner, fileId, older)({ positionMs: 10_000, watchedMs: 0 }),
    ).toEqual({ applied: false, watched: false });
    expect((await startOf(shelf.owner, titleId)).playbackId).not.toBe(newer.playbackId);
    expect(
      (await shelf.owner.signedIn.client.mutation(api.movies.play.start, { titleId }))
        .resumePositionMs,
    ).toBe(40_000);

    const rows = await viewingsSince(shelf.owner, fileId, older.startedAt);

    expect(rows.map((row) => [row.startedAt, row.fromPositionMs, row.toPositionMs])).toEqual([
      [newer.startedAt, 40_000, 40_000],
      [older.startedAt, 10_000, 10_000],
    ]);
  });

  it("record an offline viewing once however often it is sent, on the server's clock", async () => {
    const fileId = fileIn(shelf, "Tears of Steel");
    const startedAt = deviceNow() - 60_000;
    const since = startedAt + CLOCK_OFFSET_MS;

    const send = (
      viewingStart: number,
      watchedMs: number,
      playedAt: number,
      positionMs = 20_000 + watchedMs,
    ) =>
      shelf.aiko.signedIn.client.mutation(api.movies.play.reportOffline, {
        fileId,
        positionMs,
        durationMs: 600_000,
        playedAt,
        clockOffsetMs: CLOCK_OFFSET_MS,
        viewing: {
          startedAt: viewingStart,
          fromPositionMs: 20_000,
          watchedMs,
          utcOffsetMinutes: -300,
        },
      });

    await send(startedAt, 40_000, startedAt + 41_000);
    await send(startedAt, 40_000, startedAt + 41_000);
    await send(startedAt, 999_999, startedAt + 50_000);
    await send(startedAt - 600_000, 5_000, startedAt - 590_000);
    // Paused, then moved to 300 s, so the next report counts the same; then the earlier one again.
    await send(startedAt - 600_000, 5_000, startedAt - 580_000, 300_000);
    await send(startedAt - 600_000, 5_000, startedAt - 590_000);

    const rows = await viewingsSince(shelf.aiko, fileId, since - 600_000);

    expect(rows.map((row) => [row.offline, row.fromPositionMs, row.toPositionMs])).toEqual([
      [true, 20_000, 20_000 + 999_999],
      [true, 20_000, 300_000],
    ]);
    // Bounded by the 50 seconds it played on the device's clock.
    expect(rows[0]?.watchedMs).toBe(50_000 + WATCHED_SLACK_MS);
    expect(rows[1]?.watchedMs).toBe(5_000);
    expect(rows.map((row) => [row.startedAt, row.lastAt])).toEqual([
      [since, since + 50_000],
      [since - 600_000, since - 580_000],
    ]);
    expect(rows[0]?.utcOffsetMinutes).toBe(-300);
    expect(rows[0]?.session).toBe(false);
  });

  it("record an offline viewing as played, however late its calls arrive", async () => {
    const titleId = titleIn(shelf, "Big Buck Bunny");
    const fileId = fileIn(shelf, "Big Buck Bunny");
    // The viewing started 90 seconds ago on the server's clock. The call the phone made 10 seconds
    // in waited 70 seconds in its Convex client through an outage, and arrives now with the
    // arguments it was made with; the call made as the viewer left, 19 seconds in, arrives next.
    const startedAt = Date.now() - 90_000;

    const send = (watchedMs: number) =>
      shelf.owner.signedIn.client.mutation(api.movies.play.reportOffline, {
        fileId,
        positionMs: watchedMs,
        durationMs: 600_000,
        playedAt: startedAt - CLOCK_OFFSET_MS + watchedMs,
        clockOffsetMs: CLOCK_OFFSET_MS,
        viewing: {
          startedAt: startedAt - CLOCK_OFFSET_MS,
          fromPositionMs: 0,
          watchedMs,
          utcOffsetMinutes: 60,
        },
      });

    expect(await send(10_000)).toEqual({ applied: true, watched: false });
    expect(await send(19_058)).toEqual({ applied: true, watched: false });

    const rows = await viewingsSince(shelf.owner, fileId, startedAt - 600_000);

    expect(
      rows.map((row) => [row.offline, row.startedAt, row.lastAt, row.watchedMs, row.toPositionMs]),
    ).toEqual([[true, startedAt, startedAt + 19_058, 19_058, 19_058]]);

    const resumed = await shelf.owner.signedIn.client.query(
      api.movies.history.continueWatching,
      {},
    );

    expect(resumed.find((item) => item.title.id === titleId)?.progress).toMatchObject({
      positionMs: 19_058,
    });
  });

  it("take an older app's send time, keep every time at or before now, and refuse a clock it cannot read", async () => {
    const fileId = fileIn(shelf, "Caminandes", 1);

    const send = (clock: { clockOffsetMs?: number; sentAt?: number }, startedAt: number) =>
      shelf.sam.signedIn.client.mutation(api.movies.play.reportOffline, {
        fileId,
        positionMs: 20_000,
        durationMs: 600_000,
        playedAt: startedAt + 20_000,
        ...clock,
        viewing: { startedAt, fromPositionMs: 0, watchedMs: 20_000, utcOffsetMinutes: 0 },
      });

    // An app build that sends no offset sends its clock as it sent the call: the server takes the
    // time since then for its skew.
    const sentBefore = Date.now();
    const sentAt = deviceNow();

    await send({ sentAt }, sentAt - 30_000);

    const sentAfter = Date.now();

    // An offset that puts a viewing's times past the server's clock records them as now.
    await send({ clockOffsetMs: CLOCK_OFFSET_MS }, Date.now());

    const aheadAfter = Date.now();

    expect(
      await Promise.all(
        [{}, { clockOffsetMs: 0.5 }, { sentAt: -1 }, { sentAt: 1.5 }].map((clock) =>
          refusal(send(clock, deviceNow())),
        ),
      ),
    ).toEqual(["invalid_args", "invalid_args", "invalid_args", "invalid_args"]);

    const [ahead, older, ...rest] = await viewingsSince(shelf.sam, fileId, sentBefore - 60_000);

    expect(rest).toEqual([]);
    expect(older?.startedAt).toBeGreaterThanOrEqual(sentBefore - 30_000);
    expect(older?.startedAt).toBeLessThanOrEqual(sentAfter - 30_000);
    expect(older?.lastAt).toBe((older?.startedAt ?? 0) + 20_000);
    expect(older?.watchedMs).toBe(20_000);
    expect(ahead?.startedAt).toBeGreaterThanOrEqual(sentAfter);
    expect(ahead?.startedAt).toBeLessThanOrEqual(aheadAfter);
    expect(ahead?.lastAt).toBe(ahead?.startedAt);
    // Its watched time fits the 20 seconds between its times on the device's own clock.
    expect(ahead?.watchedMs).toBe(20_000);
  });

  it("keep an offline viewing's watched time when the phone's clock is set right before it is sent", async () => {
    const fileId = fileIn(shelf, "Pioneer One");
    // Watched offline for 20 seconds on a phone whose clock ran an hour fast, then set right
    // before the first send: the offset it measures is about 0, so both times land past now.
    const startedAt = Date.now() + CLOCK_OFFSET_MS - 20_000;

    const send = (watchedMs: number, playedMs: number) =>
      shelf.mateo.signedIn.client.mutation(api.movies.play.reportOffline, {
        fileId,
        positionMs: watchedMs,
        durationMs: 600_000,
        playedAt: startedAt + playedMs,
        clockOffsetMs: 0,
        viewing: { startedAt, fromPositionMs: 0, watchedMs, utcOffsetMinutes: 0 },
      });

    const before = Date.now();

    await send(20_000, 20_000);

    const [first, ...others] = await viewingsSince(shelf.mateo, fileId, before);
    const firstAfter = Date.now();

    expect(others).toEqual([]);
    expect(first?.watchedMs).toBe(20_000);
    expect(first?.startedAt).toBeGreaterThanOrEqual(before);
    expect(first?.lastAt).toBeLessThanOrEqual(firstAfter);

    // A later report of the same viewing grows its watched time by the device's clock, and one
    // that claims more than its own 40 seconds allows is cut.
    await send(30_000, 30_000);

    const [second] = await viewingsSince(shelf.mateo, fileId, before);

    expect(second?.watchedMs).toBe(30_000);

    await send(999_999, 40_000);

    const [cut, ...rest] = await viewingsSince(shelf.mateo, fileId, before);

    expect(rest).toEqual([]);
    expect(cut?.watchedMs).toBe(40_000 + WATCHED_SLACK_MS);
    expect(cut?.startedAt).toBe(first?.startedAt);
    expect(cut?.lastAt).toBeLessThanOrEqual(Date.now());
  });

  it("page each person's own viewings, newest first, and let no one else write or read them", async () => {
    const titleId = titleIn(shelf, "Caminandes");
    const [episode] = await seasonOf(shelf.aiko.signedIn.client, titleId, 1);

    if (episode === undefined) throw new Error("Caminandes has no first episode");

    const fileId = fileIn(shelf, "Caminandes");

    const first = await shelf.aiko.signedIn.client.mutation(api.movies.play.start, {
      titleId,
      episodeId: episode.id,
    });

    await reportOf(shelf.aiko, fileId, first)({ positionMs: 1_000, watchedMs: 0 });
    await sleep(5);

    const second = await startOf(shelf.aiko, titleIn(shelf, "Sintel"));

    await reportOf(shelf.aiko, fileIn(shelf, "Sintel"), second)({ positionMs: 0, watchedMs: 0 });

    const pageOne = await shelf.aiko.signedIn.client.query(api.movies.history.viewings, {
      paginationOpts: { numItems: 1, cursor: null },
    });

    const pageTwo = await shelf.aiko.signedIn.client.query(api.movies.history.viewings, {
      paginationOpts: { numItems: 1, cursor: pageOne.continueCursor },
    });

    expect([...pageOne.page, ...pageTwo.page].map((row) => row.startedAt)).toEqual([
      second.startedAt,
      first.startedAt,
    ]);
    expect(pageTwo.page[0]).toMatchObject({
      name: "Caminandes",
      episodeId: episode.id,
      episode: { seasonNumber: 1, episodeNumber: 1, name: episode.name },
    });

    expect(
      await refusal(reportOf(shelf.outsider, fileId, first)({ positionMs: 2_000, watchedMs: 0 })),
    ).toBe("not_found");
    await reportOf(shelf.sam, fileId, first)({ positionMs: 5_000, watchedMs: 1 });
    expect(
      await refusal(reportOf(shelf.aiko, fileId, first)({ positionMs: 2_000, watchedMs: -1 })),
    ).toBe("invalid_args");
    expect(
      await refusal(
        shelf.aiko.signedIn.client.mutation(api.movies.play.report, {
          fileId,
          positionMs: 2_000,
          event: "tick",
          playbackId: first.playbackId,
          startedAt: first.startedAt,
          viewing: { watchedMs: 1, session: false, utcOffsetMinutes: 24 * 60 },
        }),
      ),
    ).toBe("invalid_args");

    const [aikos] = await viewingsSince(shelf.aiko, fileId, first.startedAt);
    const sams = await viewingsSince(shelf.sam, fileId, first.startedAt);

    expect([aikos?.toPositionMs, aikos?.watchedMs]).toEqual([1_000, 0]);
    expect(sams.map((row) => [row.toPositionMs, row.watchedMs])).toEqual([[5_000, 1]]);
    expect(await viewingsSince(shelf.outsider, fileId, first.startedAt)).toEqual([]);
    expect(
      (await viewingsOf(shelf.mateo)).filter((row) => row.startedAt === first.startedAt),
    ).toEqual([]);
  });

  it("record no viewing for a report that carries none, saving its progress as before", async () => {
    const titleId = titleIn(shelf, "Pioneer One");
    const fileId = fileIn(shelf, "Pioneer One");
    const start = await startOf(shelf.mateo, titleId);

    expect(
      await shelf.mateo.signedIn.client.mutation(api.movies.play.report, {
        fileId,
        positionMs: 590_000,
        durationMs: 600_000,
        event: "ended",
        playbackId: start.playbackId,
        startedAt: start.startedAt,
      }),
    ).toEqual({ applied: true, watched: true });
    expect(await viewingsSince(shelf.mateo, fileId, start.startedAt)).toEqual([]);
  });

  it("keep viewings, with the names they had, once their library is removed", async () => {
    if (stack === undefined) return;

    const show = scannedTitle("show", `nfo:gone-${Math.random()}`, "Gone Show");

    const library = await scanInto(stack, shelf.owner, "Gone", (root) => [
      episodeFile(join(root, "Gone Show", "1.mkv"), show, 2, 3),
    ]);

    await finishJob(stack, library.lease);

    const [file] = library.files;

    if (file === undefined) throw new Error("the scan landed no file");

    const fileId = file.fileId;
    const titleId = file.titleId;
    const start = await startOf(shelf.owner, titleId);

    await reportOf(shelf.owner, fileId, start)({ positionMs: 1_000, watchedMs: 1_000 });

    const [before] = await viewingsSince(shelf.owner, fileId, start.startedAt);

    await shelf.owner.signedIn.client.mutation(api.core.libraries.remove, {
      libraryId: library.libraryId,
    });
    await eventually(
      "the removed library's rows to go",
      async () => ((await hasRows(stack, library.libraryId)) ? null : true),
      120_000,
    );

    expect(before).toMatchObject({
      name: "Gone Show",
      episode: { seasonNumber: 2, episodeNumber: 3 },
    });
    expect(await viewingsSince(shelf.owner, fileId, start.startedAt)).toEqual([before]);
  });
});
