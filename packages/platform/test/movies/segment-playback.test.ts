import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import { member } from "../devices";
import { runServer } from "../service";
import { coreStackFromEnvFile } from "../stack-env";
import { Reprobed, claimJob, finishJob, moviesLibrary, upsert } from "./catalog";
import { episodeFile, scannedTitle } from "./scanned";

const stack = coreStackFromEnvFile();

const durationMs = 600_000;

const early = { title: "End Credits", startMs: 510_000, endMs: 559_000 };

const scene = { title: "Stinger", startMs: early.endMs, endMs: 585_000 };

const final = { title: "End Credits", startMs: scene.endMs, endMs: durationMs };

describe.skipIf(stack === undefined)("movie segment playback", { timeout: 180_000 }, () => {
  it("protects scenes and resumes rewatches while advancing only after final credits", async () => {
    if (stack === undefined) return;

    const admin = await member(stack, "segment-playback", "admin");
    const { client } = admin.signedIn;
    const { scanJobId, roots } = await moviesLibrary(admin, "Episodes with scenes");
    const lease = await claimJob(stack, "movies.scan", scanJobId);
    const show = scannedTitle("show", "nfo:credits", "Credits");

    const items = [1, 2, 3].map((number) => {
      const path = join(roots[0] ?? "", `episode-${number}.mkv`);
      const item = episodeFile(path, show, 1, number, true);
      const chapters = number === 1 ? [early, scene, final] : [{ ...early, endMs: durationMs }];

      item.file.probe = { ...item.file.probe, durationMs, chapters };

      return item;
    });

    const landed = await upsert(stack, lease, items);

    await finishJob(stack, lease);

    if (landed.outcome !== "held") throw new Error("Scan lease lost");

    const [one, two, three] = landed.value.files;

    if (one?.episodeId == null || two?.episodeId == null || three?.episodeId == null)
      throw new Error("Missing episode");

    const { titleId } = one;
    const first = { titleId, episodeId: one.episodeId };
    const second = { titleId, episodeId: two.episodeId };
    const third = { titleId, episodeId: three.episodeId };
    const start = api.movies.play.start;
    const opened = await client.mutation(start, first);

    expect(opened.file.segments).toMatchObject([
      { source: "chapter", kind: "credits", final: false },
      { source: "chapter", kind: "credits", final: true },
    ]);
    expect(opened.recentPrevious).toBe(false);

    const report = (play: typeof opened, positionMs: number) =>
      client.mutation(api.movies.play.report, {
        fileId: play.file.id,
        playbackId: play.playbackId,
        startedAt: play.startedAt,
        event: "pause",
        positionMs,
      });

    expect(await report(opened, scene.startMs)).toEqual({ applied: true, watched: false });
    expect(await client.query(api.movies.history.continueWatching, {})).toMatchObject([
      { reason: "resume", episode: { id: one.episodeId } },
    ]);
    expect((await client.mutation(start, second)).recentPrevious).toBe(false);

    const resumed = await client.mutation(start, { titleId });

    expect(resumed.resumePositionMs).toBe(scene.startMs);
    expect(await report(resumed, final.startMs)).toEqual({ applied: true, watched: true });
    expect(await client.query(api.movies.history.continueWatching, {})).toMatchObject([
      { reason: "next", episode: { id: two.episodeId } },
    ]);
    expect(await client.mutation(start, { titleId })).toMatchObject({
      episodeId: two.episodeId,
      recentPrevious: true,
    });

    const replay = await client.mutation(start, first);

    expect(replay.resumePositionMs).toBe(0);
    expect(await report(replay, 10_000)).toEqual({ applied: true, watched: true });
    expect((await client.mutation(start, first)).resumePositionMs).toBe(10_000);

    const offline = (hours: number) =>
      client.mutation(api.movies.play.reportOffline, {
        fileId: two.fileId,
        playedAt: Date.now() - hours * 3_600_000,
        clockOffsetMs: 0,
        durationMs,
        positionMs: early.startMs,
      });

    expect(await offline(49)).toEqual({ applied: true, watched: true });
    expect((await client.mutation(start, third)).recentPrevious).toBe(false);
    await client.mutation(api.movies.history.markWatched, second);
    expect((await client.mutation(start, third)).recentPrevious).toBe(false);
    await client.mutation(api.movies.history.markUnwatched, second);
    expect(await offline(47)).toEqual({ applied: true, watched: true });
    expect((await client.mutation(start, third)).recentPrevious).toBe(true);
  });

  it("applies refreshed chapters synchronously and rejects stale and unsafe timelines", async () => {
    if (stack === undefined) return;

    const admin = await member(stack, "segment-refresh", "admin");
    const { client } = admin.signedIn;
    const { scanJobId, roots } = await moviesLibrary(admin, "Updated chapters");
    const lease = await claimJob(stack, "movies.scan", scanJobId);
    const show = scannedTitle("show", "nfo:refresh", "Refresh");
    const path = join(roots[0] ?? "", "episode.mkv");
    const item = episodeFile(path, show, 1, 1, true);
    const landed = await upsert(stack, lease, [item]);

    if (landed.outcome !== "held") throw new Error("Scan lease lost");

    const [one] = landed.value.files;

    if (one?.episodeId == null) throw new Error("Missing episode");

    const probe = { ...item.file.probe, durationMs, chapters: [early, scene] };
    const file = { path, sizeBytes: 1, mtimeMs: 1, probe, probeRevision: 4 };
    const start = () => client.mutation(api.movies.play.start, { titleId: one.titleId });

    await runServer(
      stack,
      api.movies.scanner.reprobed,
      { lease, files: [file, { ...file, sizeBytes: 2, probe: item.file.probe }] },
      Reprobed,
    );

    expect((await start()).file.segments).toMatchObject([{ kind: "credits", final: false }]);

    expect(
      await client.mutation(api.movies.play.reportOffline, {
        fileId: one.fileId,
        playedAt: Date.now(),
        clockOffsetMs: 0,
        durationMs,
        positionMs: durationMs - 1,
      }),
    ).toEqual({ applied: true, watched: false });
    expect((await start()).resumePositionMs).toBe(durationMs - 1);

    await runServer(
      stack,
      api.movies.scanner.reprobed,
      { lease, files: [{ ...file, probe: { ...probe, unsafeChapters: true } }] },
      Reprobed,
    );
    expect((await start()).file.segments).toEqual([]);
    await finishJob(stack, lease);
  });
});
