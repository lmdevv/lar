import { join } from "node:path";

import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api } from "../../convex/_generated/api";
import { member } from "../devices";
import { runServer } from "../service";
import { coreStackFromEnvFile } from "../stack-env";
import {
  answer,
  cancelQueued,
  claimJob,
  claimNext,
  finishJob,
  type Lease,
  moviesLibrary,
  upsert,
} from "./catalog";
import { episodeFile, movieFile, scannedTitle } from "./scanned";

const stack = coreStackFromEnvFile();

const intro = { kind: "intro", startMs: 1_000, endMs: 13_000 } as const;

const match = { ...intro, source: "audio", confidence: 0.91 } as const;

const credits = {
  kind: "credits",
  final: true,
  source: "audio",
  startMs: 50_000,
  endMs: 60_000,
  confidence: 0.9,
} as const;

const input = Schema.Struct({
  fileId: Schema.String,
  revision: Schema.String,
  seed: Schema.Boolean,
  stingerHint: Schema.optionalKey(Schema.Boolean),
});

const inputs = answer(Schema.Struct({ target: input, peers: Schema.Array(input) }));

const readInputs = (core: NonNullable<typeof stack>, lease: Lease) =>
  runServer(core, api.movies.segmentJobs.segmentInputs, { lease }, inputs);

describe.skipIf(stack === undefined)("segment analysis", { timeout: 120_000 }, () => {
  it("uses one queued analysis when thumbnails finish first and skips an unchanged rescan", async () => {
    if (stack === undefined) return;

    const admin = await member(stack, "segments-queued", "admin");
    const { roots, scanJobId } = await moviesLibrary(admin, "Queued analysis");
    const scan = await claimJob(stack, "movies.scan", scanJobId);
    const movie = movieFile(join(roots[0] ?? "", "Film.mkv"), 1, 1, undefined, true);

    movie.title.tags = ["aftercreditsstinger"];

    await cancelQueued(stack, "movies.trickplay");
    await cancelQueued(stack, "movies.segments");

    const landed = await upsert(stack, scan, [movie]);
    const file = landed.outcome === "held" ? landed.value.files[0] : undefined;

    if (file === undefined) throw new Error("Missing scanned movie");

    const thumbnails = await claimNext(stack, "movies.trickplay");

    await runServer(
      stack,
      api.movies.trickplay.recordTrickplay,
      {
        lease: thumbnails,
        fileId: file.fileId,
        sizeBytes: 1,
        mtimeMs: 1,
        manifest: {
          version: "v1",
          intervalMs: 10_000,
          tileWidth: 320,
          tileHeight: 180,
          columns: 10,
          rows: 10,
          thumbnailCount: 6,
          sheetCount: 1,
        },
      },
      answer(Schema.Null),
    );

    await finishJob(stack, thumbnails);

    const lease = await claimNext(stack, "movies.segments");

    const snapshot = await readInputs(stack, lease);

    expect(snapshot).toMatchObject({ outcome: "held", value: { target: { stingerHint: true } } });

    const saveEmpty = (held: Lease) =>
      runServer(
        stack,
        api.movies.segmentJobs.recordSegments,
        { lease: held, segments: [], peers: [] },
        answer(Schema.String),
      );

    expect(await saveEmpty(lease)).toEqual({ outcome: "held", value: "saved" });

    await finishJob(stack, lease);
    await upsert(stack, scan, [movie]);

    const waiting = await runServer(
      stack,
      api.core.jobs.worker.waiting,
      { kinds: ["movies.segments"] },
      Schema.Array(Schema.Struct({ ready: Schema.Boolean })),
    );

    expect(waiting).toEqual([{ ready: false }]);

    const client = admin.signedIn.client;
    const { fileId } = file;
    const { get, edit } = api.movies.segments;

    const correct = async (segments: Array<typeof intro>) => {
      const { revision } = await client.query(get, { fileId });

      await client.mutation(edit, { fileId, revision, segments, suppressed: [] });
    };

    await correct([intro]);
    const masked = await claimNext(stack, "movies.segments");

    await correct([]);
    expect(await saveEmpty(masked)).toEqual({ outcome: "held", value: "stale" });
    await finishJob(stack, masked);

    const rematch = await claimNext(stack, "movies.segments");

    const target = await readInputs(stack, rematch);

    expect(target).toMatchObject({ outcome: "held", value: { target: { fileId } } });

    await finishJob(stack, rematch);
    await finishJob(stack, scan);
  });

  it("rematches only siblings, protects manual edits and rejects obsolete leases and revisions", async () => {
    if (stack === undefined) return;

    const admin = await member(stack, "segments-worker", "admin");
    const { roots, scanJobId } = await moviesLibrary(admin, "Segment analysis");
    const scan = await claimJob(stack, "movies.scan", scanJobId);
    const [root = ""] = roots;
    const show = scannedTitle("show", "episodes", "The Test");

    const episode = (n: number, version = 1) =>
      episodeFile(join(root, `${String(n)}.mkv`), show, 1, n, true, version);

    const landed = await upsert(stack, scan, [
      episode(1),
      episode(2),
      episodeFile(join(root, "alternate.mkv"), show, 1, 1, true),
      episodeFile(join(root, "another-season.mkv"), show, 2, 1, true),
    ]);

    if (landed.outcome !== "held") throw new Error("Scan stopped");

    const [first, second] = landed.value.files;

    if (first === undefined || second === undefined) throw new Error("Missing scanned episodes");

    await cancelQueued(stack, "movies.segments");

    const client = admin.signedIn.client;
    const read = (fileId: typeof first.fileId) => client.query(api.movies.segments.get, { fileId });

    await client.mutation(api.movies.segments.edit, {
      fileId: first.fileId,
      revision: (await read(first.fileId)).revision,
      seed: true,
      segments: [intro],
      suppressed: [],
    });

    const lease = await claimNext(stack, "movies.segments");

    const snapshot = async () => {
      const held = await readInputs(stack, lease);

      if (held.outcome !== "held") throw new Error("Worker stopped");

      expect(held.value.target).toMatchObject({ fileId: first.fileId, seed: true });
      expect(held.value.peers.map((peer) => peer.fileId)).toEqual([second.fileId]);

      const [peer] = held.value.peers;

      if (peer === undefined) throw new Error("No peer");

      return peer.revision;
    };

    const save = (revision: string) =>
      runServer(
        stack,
        api.movies.segmentJobs.recordSegments,
        {
          lease,
          segments: [match],
          peers: [{ fileId: second.fileId, revision, segments: [match, credits] }],
        },
        answer(Schema.String),
      );

    const before = await snapshot();

    const replacement = episode(2, 2);
    const nextChapter = { title: "Chapter 2", startMs: 11_800, endMs: 60_000 };

    replacement.file.probe = { ...replacement.file.probe, chapters: [nextChapter] };
    await upsert(stack, scan, [replacement]);
    expect(await save(before)).toEqual({ outcome: "held", value: "retry" });
    expect((await read(second.fileId)).segments).toEqual([]);

    await cancelQueued(stack, "movies.segments");
    const current = await snapshot();

    expect(await save(current)).toEqual({ outcome: "held", value: "saved" });
    expect((await read(first.fileId)).segments).toEqual([
      { ...intro, source: "manual", confidence: 1 },
    ]);
    const bounded = { ...match, endMs: nextChapter.startMs };

    expect((await read(second.fileId)).segments).toEqual([bounded]);

    await upsert(stack, scan, [episode(1, 2)]);
    expect(await save(current)).toEqual({ outcome: "held", value: "stale" });
    expect((await read(first.fileId)).segments).toEqual([]);

    await finishJob(stack, lease);
    expect(await save(current)).toEqual({ outcome: "lost" });

    const recheck = await claimNext(stack, "movies.segments");

    const rechecking = await readInputs(stack, recheck);

    expect(rechecking).toMatchObject({
      outcome: "held",
      value: { target: { fileId: second.fileId } },
    });
    await finishJob(stack, recheck);
    await finishJob(stack, scan);
  });
});
