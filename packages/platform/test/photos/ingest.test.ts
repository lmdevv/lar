import { photoVersion } from "@lar-media/contracts/photos";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { patchByHand, runFunction } from "../admin";
import { eventually, retrying } from "../core/jobs/driver";
import { listedJob } from "../core/jobs/listed";
import { inOrder } from "../../convex/core/lib/inOrder";
import { makeTree, removeTree } from "../core/libraries/files";
import { claimScanOf, scanCalls } from "../core/libraries/scanner";
import type { ScanLease } from "../core/libraries/scanner";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { runServer } from "../service";
import { unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { makeVault, tallyOf, timelinePage } from "./seed";
import {
  claimJob,
  claimReading,
  commit,
  finish,
  hurry,
  isSame,
  ready,
  settleCopy,
  storedOf,
  toRead,
  videoTarget,
} from "./worker";
import type { PhotoLease } from "./worker";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 14, 12);

const MINUTE = 60 * 1000;

const roots: Array<string> = [];

afterAll(async () => {
  await Promise.all(roots.map(removeTree));
});

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered this one through `v.id("photos")`, which checks it again when a test sends it.
const isPhotoId = (value: unknown): value is Id<"photos"> => Schema.is(Schema.String)(value);

const PhotoIds = Schema.Array(Schema.declare(isPhotoId));

/** Adds photos to a new vault as finished uploads, waiting to be read. */
const uploaded = async (core: CoreStack, names: ReadonlyArray<string>) => {
  const who = await member(core, "uploads");
  const vaultId = await makeVault(core, who.userId);

  const photoIds = await runFunction(
    core,
    internal.photos.probe.upload,
    { vaultId, names: [...names] },
    PhotoIds,
  );

  return { who, vaultId, photoIds };
};

const never = (): never => {
  throw new Error("The test's own photo is missing");
};

const Written = serverFunctions.photosUpsert.result;

interface OpenScan {
  readonly admin: Member;
  readonly libraryId: Id<"libraries">;
  readonly folder: string;
  readonly lease: ScanLease;
}

/** A new photo library over a real, empty folder, with its scan held and its folder claimed. */
const scanning = async (core: CoreStack): Promise<OpenScan> => {
  const admin = await sharedAdmin(core);
  const folder = await makeTree(["unused.txt"]);

  roots.push(folder);

  const { libraryId } = await admin.signedIn.client.mutation(api.core.libraries.create, {
    name: `Photos ${unique()}`,
    kind: "photos",
    folders: [folder],
  });

  const calls = scanCalls(core, `photos-${unique()}`);
  const lease = await claimScanOf(calls, "photos", libraryId);

  expect(await calls.claimOwn(lease, "photos")).toBe("held");

  return { admin, libraryId, folder, lease };
};

const upsert = (
  core: CoreStack,
  { lease, folder }: OpenScan,
  names: ReadonlyArray<string>,
  { mtimeMs = JULY, reread = false } = {},
) =>
  retrying(() =>
    runServer(
      core,
      api.photos.scanner.upsert,
      {
        lease,
        files: names.map((name) => ({ path: `${folder}/${name}`, bytes: 1000, mtimeMs })),
        reread,
      },
      Written,
    ),
  );

const shownIn = async (scan: OpenScan) =>
  (await timelinePage(scan.admin.signedIn, { place: scan.libraryId })).page;

// SAFETY: as `isPhotoId`, for `photoGarbage` ids.
const isGarbageId = (value: unknown): value is Id<"photoGarbage"> =>
  Schema.is(Schema.String)(value);

const garbageOf = (core: CoreStack, photoId: Id<"photos">) =>
  runFunction(
    core,
    internal.photos.probe.garbageOf,
    { photoId },
    Schema.Array(Schema.Struct({ id: Schema.declare(isGarbageId), path: Schema.String })),
  );

/** Fails up to `times` tries of a photo that waits to be read, without the waits between them. */
const failReading = async (
  core: CoreStack,
  photoId: Id<"photos">,
  times = Number.POSITIVE_INFINITY,
): Promise<void> => {
  const job = await claimReading(core, photoId);

  await commit(core, job.lease, photoId, { outcome: "failed" });
  await finish(core, job.lease);

  if (times > 1 && (await hurry(core, photoId)) !== null) {
    await failReading(core, photoId, times - 1);
  }
};

/** Ends a job as a worker does whose calls fail, `times` times, claiming it again in between. */
const failTimes = async (
  core: CoreStack,
  times: number,
  first: { readonly lease: PhotoLease } | null,
  claim: () => Promise<{ readonly lease: PhotoLease }>,
): Promise<void> => {
  const { lease } = first ?? (await claim());

  await finish(core, lease, { outcome: "failed", error: "Unreachable", retry: true });

  if (first !== null || times > 1) {
    await failTimes(core, first === null ? times - 1 : times, null, claim);
  }
};

/** Runs the step of the hourly search that comes to the photos of `batch`, and to no others. */
const sweepBatch = (core: CoreStack, batch: string) =>
  retrying(() =>
    runFunction(
      core,
      internal.photos.leftovers.photos,
      { after: batch.slice(0, -1), before: `${batch}~` },
      Schema.Null,
    ),
  );

/** Tells the core that a scan did not find the file `name`. */
const vanish = (core: CoreStack, { lease, folder }: OpenScan, name: string) =>
  retrying(() =>
    runServer(
      core,
      api.photos.scanner.missing,
      { lease, paths: [`${folder}/${name}`] },
      serverFunctions.photosMissing.result,
    ),
  );

/** What the core tells the held scan of its library's files. */
const knownOf = async (core: CoreStack, { lease }: OpenScan) => {
  const answer = await runServer(
    core,
    api.photos.scanner.known,
    { lease, cursor: null },
    serverFunctions.photosKnown.result,
  );

  return answer.outcome === "held" ? answer.value.files : never();
};

const nameOf = async ({ admin }: OpenScan, photoId: Id<"photos">): Promise<string> =>
  (await admin.signedIn.client.query(api.photos.assets.get, { photoId })).name;

describe.skipIf(stack === undefined)("reading photos", { timeout: 180_000 }, () => {
  it("adds what a scan finds, reads again what changed, and keeps what vanished", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);
    const names = Array.from({ length: 40 }, (_, n) => `p${n}.jpg`);

    expect(await upsert(stack, scan, [...names, "notes.txt"])).toEqual({
      outcome: "held",
      value: { added: 40, reading: 40 },
    });

    const shown = await shownIn(scan);

    expect(shown.length).toBe(40);
    expect(new Set(shown.map((photo) => photo.state))).toEqual(new Set(["processing"]));

    // The same files again are neither added nor read.
    expect(await upsert(stack, scan, names)).toMatchObject({ value: { added: 0, reading: 0 } });

    const [first = never()] = shown;
    const job = await claimReading(stack, first.id);

    expect(job.payload.photoIds.length).toBeLessThanOrEqual(32);
    await commit(stack, job.lease, first.id, ready(Date.UTC(2020, 0, 2)));

    const version = photoVersion(job.payload.batch, job.lease.attempt);
    const path = `${scan.folder}/${await nameOf(scan, first.id)}`;

    // A changed file is read again, and shown as it was until then.
    await upsert(stack, scan, [path.slice(scan.folder.length + 1)], { mtimeMs: JULY + 1 });

    const [waiting] = await storedOf(stack, [first.id]);

    expect(waiting).toMatchObject({ state: "ready", version });
    expect(waiting?.batch).toContain("-");

    expect(
      await retrying(() =>
        runServer(
          stack,
          api.photos.scanner.missing,
          { lease: scan.lease, paths: [path] },
          serverFunctions.photosMissing.result,
        ),
      ),
    ).toEqual({ outcome: "held", value: { marked: 1 } });

    expect(await storedOf(stack, [first.id])).toMatchObject([
      { shelf: "missing", state: "processing", batch: null },
    ]);

    expect((await shownIn(scan)).length).toBe(39);

    // The file returns, and the same photo with it.
    expect(
      await upsert(stack, scan, [path.slice(scan.folder.length + 1)], { mtimeMs: JULY + 1 }),
    ).toMatchObject({ value: { added: 1, reading: 1 } });

    expect((await shownIn(scan)).map((photo) => photo.id)).toContain(first.id);

    const tally = await tallyOf(stack, scan.libraryId);

    expect(tally.kept).toEqual(tally.counted);
    await finish(stack, job.lease);
    await finish(stack, scan.lease);
  });

  it("takes no reading of a file that changed while it was read", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["a.jpg"]);

    const [photo = never()] = await shownIn(scan);
    const old = await claimReading(stack, photo.id);

    await upsert(stack, scan, ["a.jpg"], { mtimeMs: JULY + 5 });

    expect(await commit(stack, old.lease, photo.id, ready(JULY))).toEqual({
      outcome: "held",
      value: { taken: false },
    });

    await finish(stack, old.lease);

    const job = await claimReading(stack, photo.id);

    expect(await toRead(stack, job.lease)).toMatchObject({
      value: { photos: [{ source: { kind: "file", mtimeMs: JULY + 5, folders: [scan.folder] } }] },
    });

    expect(await commit(stack, job.lease, photo.id, ready(JULY))).toMatchObject({
      value: { taken: true },
    });

    await finish(stack, job.lease);
    await finish(stack, scan.lease);
  });

  it("saves each photo of a batch by itself, a bad one among them", async () => {
    if (stack === undefined) return;
    const { who, photoIds, vaultId } = await uploaded(stack, ["a.jpg", "bad.jpg", "c.jpg"]);
    const [a = never(), bad = never(), c = never()] = photoIds;
    const job = await claimReading(stack, a);

    expect(await toRead(stack, job.lease)).toMatchObject({
      value: {
        gone: [],
        photos: [
          { name: "a.jpg", source: { kind: "upload", vaultId, uploadId: "a.jpg" } },
          { name: "bad.jpg" },
          { name: "c.jpg" },
        ],
      },
    });

    await commit(stack, job.lease, a, ready(JULY));
    await commit(stack, job.lease, bad, { outcome: "failed" });
    await commit(stack, job.lease, c, ready(Date.UTC(2023, 1, 1)));
    await finish(stack, job.lease);

    const version = photoVersion(job.payload.batch, job.lease.attempt);

    const stored = await storedOf(stack, photoIds);
    const batch = stored[1]?.batch ?? null;

    expect(batch).not.toBeNull();
    expect(batch).not.toBe(job.payload.batch);
    expect(stored).toEqual([
      { shelf: "timeline", state: "ready", version, batch: null, tries: 0, play: null },
      { shelf: "timeline", state: "processing", version: null, batch, tries: 1, play: null },
      { shelf: "timeline", state: "ready", version, batch: null, tries: 0, play: null },
    ]);

    const months = await who.signedIn.client.query(api.photos.timeline.months, {
      shelf: "timeline",
    });

    expect(months).toContainEqual({ month: "2024-07", count: 1 });
    expect(months).toContainEqual({ month: "2023-02", count: 1 });
  });

  it("tries a photo three times, spread out, before it counts as failed", async () => {
    if (stack === undefined) return;
    const { photoIds } = await uploaded(stack, ["bad.jpg", "fine.jpg"]);
    const [bad = never(), fine = never()] = photoIds;
    const together = await claimReading(stack, bad);

    expect(await hurry(stack, bad)).toBeNull();
    await commit(stack, together.lease, bad, { outcome: "failed" });
    await commit(stack, together.lease, fine, ready(JULY));
    await finish(stack, together.lease);

    expect(await storedOf(stack, photoIds)).toMatchObject([
      { state: "processing", tries: 1 },
      { state: "ready", tries: 0 },
    ]);
    expect(await hurry(stack, bad)).toBeGreaterThan(5 * MINUTE);

    const second = await claimReading(stack, bad);

    expect(second.payload.photoIds).toEqual([bad]);
    await commit(stack, second.lease, bad, { outcome: "failed" });
    await finish(stack, second.lease);
    expect(await hurry(stack, bad)).toBeGreaterThan(50 * MINUTE);

    const third = await claimReading(stack, bad);

    await commit(stack, third.lease, bad, { outcome: "failed" });
    await finish(stack, third.lease);

    expect(await storedOf(stack, [bad])).toMatchObject([
      { state: "failed", batch: null, tries: 0 },
    ]);
  });

  it("reads a failed photo again once a scan finds its file changed", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["bad.jpg"]);

    const [bad = never()] = await shownIn(scan);

    await failReading(stack, bad.id);
    expect(await storedOf(stack, [bad.id])).toMatchObject([{ state: "failed", batch: null }]);
    expect(await upsert(stack, scan, ["bad.jpg"])).toMatchObject({ value: { reading: 0 } });
    expect(await upsert(stack, scan, ["bad.jpg"], { mtimeMs: JULY + 1 })).toMatchObject({
      value: { reading: 1 },
    });

    const again = await claimReading(stack, bad.id);

    await commit(stack, again.lease, bad.id, ready(JULY));
    await finish(stack, again.lease);
    await finish(stack, scan.lease);
    expect(await storedOf(stack, [bad.id])).toMatchObject([{ state: "ready", tries: 0 }]);
  });

  it("keeps nothing of the file before when a replaced photo cannot be read", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);
    const { client } = scan.admin.signedIn;

    await upsert(stack, scan, ["a.jpg"]);

    const [photo = never()] = await shownIn(scan);
    const read = await claimReading(stack, photo.id);

    await commit(stack, read.lease, photo.id, ready(Date.UTC(2020, 0, 2), "video"));
    await finish(stack, read.lease);

    expect(await client.query(api.photos.assets.get, { photoId: photo.id })).toMatchObject({
      camera: { make: "Test" },
      position: { lat: 59.9, lng: 10.7 },
    });

    await upsert(stack, scan, ["a.jpg"], { mtimeMs: JULY + 1 });
    await failReading(stack, photo.id);

    expect(await client.query(api.photos.assets.get, { photoId: photo.id })).toMatchObject({
      kind: "image",
      state: "failed",
      takenAt: JULY + 1,
      takenFrom: "modified",
      takenOffset: null,
      width: null,
      height: null,
      durationMs: null,
      camera: null,
      position: null,
    });
    await finish(stack, scan.lease);
  });

  it("names every version of a photo whose folder still waits to be deleted", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["a.jpg"]);

    const [photo = never()] = await shownIn(scan);

    /** Reads the photo as its file is at `mtimeMs`; answers the new version, and those named before. */
    const read = async (mtimeMs: number) => {
      await upsert(stack, scan, ["a.jpg"], { mtimeMs });

      const { lease, payload } = await claimReading(stack, photo.id);
      const target = await toRead(stack, lease);

      await commit(stack, lease, photo.id, ready(JULY));
      await finish(stack, lease);

      return {
        version: photoVersion(payload.batch, lease.attempt),
        named: target.outcome === "held" ? target.value.named : [],
      };
    };

    const first = await read(JULY);
    const second = await read(JULY + 1);
    const third = await read(JULY + 2);

    expect(first.named).toEqual([{ photoId: photo.id, versions: [] }]);
    expect(second.named).toEqual([{ photoId: photo.id, versions: [first.version] }]);
    expect(third.named).toEqual([{ photoId: photo.id, versions: [second.version, first.version] }]);
    await finish(stack, scan.lease);
  });

  it("refuses a worker whose lease lapsed, and gives its photos to the next, no try used", async () => {
    if (stack === undefined) return;
    const { photoIds } = await uploaded(stack, ["a.jpg", "b.jpg"]);
    const [a = never(), b = never()] = photoIds;
    const stale = await claimReading(stack, a, 5000);

    await commit(stack, stale.lease, b, ready(JULY));

    const next = await claimReading(stack, a);

    expect(next.lease).toEqual({ jobId: stale.lease.jobId, attempt: stale.lease.attempt + 1 });
    expect(await commit(stack, stale.lease, a, ready(JULY))).toEqual({ outcome: "lost" });

    expect(await toRead(stack, next.lease)).toMatchObject({
      outcome: "held",
      value: {
        photos: [{ photoId: a }],
        gone: [],
        named: [
          { photoId: a, versions: [] },
          { photoId: b, versions: [photoVersion(stale.payload.batch, stale.lease.attempt)] },
        ],
      },
    });
    expect(await storedOf(stack, [a])).toMatchObject([{ state: "processing", tries: 0 }]);

    await commit(stack, next.lease, a, ready(JULY));
    await finish(stack, next.lease);
  });

  it("uses up no try of photos and videos whose jobs could not reach the core", async () => {
    if (stack === undefined) return;
    const { photoIds } = await uploaded(stack, ["a.jpg", "clip.mov"]);
    const [a = never(), clip = never()] = photoIds;
    const read = await claimReading(stack, clip);

    await commit(stack, read.lease, clip, ready(JULY, "video"));
    await failTimes(stack, 2, read, () => claimReading(stack, a));
    await failTimes(stack, 3, null, () =>
      claimJob(stack, "photos.video", ({ photoId }) => isSame(photoId, clip)),
    );

    await sweepBatch(stack, read.payload.batch);
    await runFunction(stack, internal.photos.leftovers.videos, { cursor: null }, Schema.Null);

    const again = await claimReading(stack, a);

    expect(again.payload.batch).not.toBe(read.payload.batch);
    expect(await storedOf(stack, photoIds)).toMatchObject([
      { state: "processing", tries: 0 },
      { state: "ready", play: "processing", tries: 0 },
    ]);
    await commit(stack, again.lease, a, ready(JULY));
    await finish(stack, again.lease);

    const copy = await claimJob(stack, "photos.video", ({ photoId }) => isSame(photoId, clip));

    await settleCopy(stack, copy.lease, "made");
    expect(await storedOf(stack, [clip])).toMatchObject([{ play: "ready" }]);
  });

  it("queues a photo again whose job is gone while many others wait", async () => {
    if (stack === undefined) return;
    const { photoIds } = await uploaded(stack, ["a.jpg"]);
    const [a = never()] = photoIds;
    const job = await claimReading(stack, a);

    await finish(stack, job.lease, { outcome: "failed", error: "Stopped", retry: false });
    await runFunction(stack, internal.photos.probe.crowd, { jobs: 200 }, Schema.Null);

    await sweepBatch(stack, job.payload.batch);
    await runFunction(stack, internal.photos.probe.disperse, {}, Schema.Null);

    const again = await claimReading(stack, a);

    await commit(stack, again.lease, a, ready(JULY));
    await finish(stack, again.lease);
  });

  it("puts a job back without a strike while the server cannot work", async () => {
    if (stack === undefined) return;
    const { photoIds } = await uploaded(stack, ["a.jpg"]);
    const [a = never()] = photoIds;
    const held = await claimReading(stack, a);

    expect(
      await retrying(() =>
        runServer(
          stack,
          api.photos.ingest.hold,
          { lease: held.lease, pauseMs: 1000 },
          serverFunctions.photosHold.result,
        ),
      ),
    ).toEqual({ outcome: "held", value: null });

    const next = await claimReading(stack, a);

    expect(next.lease.jobId).toBe(held.lease.jobId);

    expect(await toRead(stack, next.lease)).toMatchObject({
      value: { photos: [{ photoId: a }] },
    });

    await commit(stack, next.lease, a, ready(JULY));
    await finish(stack, next.lease);
  });

  it("makes one copy of a video for the version it has, in three tries at most", async () => {
    if (stack === undefined) return;
    const { photoIds } = await uploaded(stack, ["clip.mov", "other.mov"]);
    const [clip = never(), other = never()] = photoIds;
    const job = await claimReading(stack, clip);

    await commit(stack, job.lease, clip, ready(JULY, "video"));
    await commit(stack, job.lease, other, ready(JULY, "video"));
    await finish(stack, job.lease);

    expect(await storedOf(stack, photoIds)).toMatchObject([
      { play: "processing" },
      { play: "processing" },
    ]);

    const made = await claimJob(stack, "photos.video", ({ photoId }) => isSame(photoId, clip));

    expect(await settleCopy(stack, made.lease, "made")).toEqual({ outcome: "held", value: null });
    expect(await storedOf(stack, [clip])).toMatchObject([{ play: "ready" }]);

    const failCopy = async () => {
      const tried = await claimJob(stack, "photos.video", ({ photoId }) => isSame(photoId, other));

      expect(await settleCopy(stack, tried.lease, "failed")).toMatchObject({ outcome: "held" });

      return { waits: await hurry(stack, other), stored: await storedOf(stack, [other]) };
    };

    const first = await failCopy();
    const second = await failCopy();

    expect(first.stored).toMatchObject([{ play: "processing" }]);
    expect(first.waits).toBeGreaterThan(5 * MINUTE);
    expect(second.stored).toMatchObject([{ play: "processing" }]);
    expect(second.waits).toBeGreaterThan(50 * MINUTE);
    expect(await failCopy()).toMatchObject({ waits: null, stored: [{ play: "failed" }] });
  });

  it("copies a video that vanished before its copy was made once it is back", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["clip.mp4"]);

    const [clip = never()] = await shownIn(scan);
    const read = await claimReading(stack, clip.id);

    await commit(stack, read.lease, clip.id, ready(JULY, "video"));
    await finish(stack, read.lease);
    await vanish(stack, scan, "clip.mp4");

    const isClip = ({ photoId }: { readonly photoId: string }) => isSame(photoId, clip.id);
    const early = await claimJob(stack, "photos.video", isClip);

    expect(await videoTarget(stack, early.lease)).toEqual({ outcome: "held", value: null });
    await finish(stack, early.lease);

    expect(await upsert(stack, scan, ["clip.mp4"])).toMatchObject({
      value: { added: 1, reading: 0 },
    });

    const copy = await claimJob(stack, "photos.video", isClip);

    expect(await videoTarget(stack, copy.lease)).toMatchObject({ value: { photoId: clip.id } });
    await settleCopy(stack, copy.lease, "made");
    expect(await storedOf(stack, [clip.id])).toMatchObject([
      { shelf: "timeline", state: "ready", play: "ready" },
    ]);
    await finish(stack, scan.lease);
  });

  it("copies a video whose disk was away once a scan finds it, no try used", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["clip.mp4"]);

    const [clip = never()] = await shownIn(scan);
    const read = await claimReading(stack, clip.id);
    const isClip = ({ photoId }: { readonly photoId: string }) => isSame(photoId, clip.id);

    await commit(stack, read.lease, clip.id, ready(JULY, "video"));
    await finish(stack, read.lease);

    const away = await claimJob(stack, "photos.video", isClip);

    await settleCopy(stack, away.lease, "left");
    expect(await hurry(stack, clip.id)).toBeNull();
    expect(await upsert(stack, scan, ["clip.mp4"])).toMatchObject({
      value: { added: 0, reading: 0 },
    });
    expect(await storedOf(stack, [clip.id])).toMatchObject([
      { state: "ready", play: "processing", tries: 0 },
    ]);

    // The next one finds too little room, which the hourly sweep looks for again.
    const full = await claimJob(stack, "photos.video", isClip);

    await settleCopy(stack, full.lease, "no-room");
    expect(await storedOf(stack, [clip.id])).toMatchObject([{ play: "processing", tries: 0 }]);
    await runFunction(stack, internal.photos.leftovers.videos, { cursor: null }, Schema.Null);

    const copy = await claimJob(stack, "photos.video", isClip);

    await settleCopy(stack, copy.lease, "made");
    expect(await storedOf(stack, [clip.id])).toMatchObject([{ play: "ready" }]);
    await finish(stack, scan.lease);
  });

  it("fails what the server has no permission to read, until a scan can open it", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["clip.mp4"]);

    const [clip = never()] = await shownIn(scan);
    const read = await claimReading(stack, clip.id);

    await commit(stack, read.lease, clip.id, { outcome: "denied" });
    await finish(stack, read.lease);

    expect(await hurry(stack, clip.id)).toBeNull();
    expect(await storedOf(stack, [clip.id])).toMatchObject([
      { state: "failed", version: null, batch: null, tries: 0 },
    ]);
    expect(await knownOf(stack, scan)).toMatchObject([{ unread: false, denied: true }]);

    // The file is as it was: only that the scan asks says that the server can open it.
    expect(await upsert(stack, scan, ["clip.mp4"])).toMatchObject({
      value: { added: 0, reading: 1 },
    });
    expect(await knownOf(stack, scan)).toMatchObject([{ unread: false, denied: false }]);

    const again = await claimReading(stack, clip.id);

    await commit(stack, again.lease, clip.id, ready(JULY, "video"));
    await finish(stack, again.lease);

    const copy = await claimJob(stack, "photos.video", ({ photoId }) => isSame(photoId, clip.id));

    await settleCopy(stack, copy.lease, "denied");
    expect(await hurry(stack, clip.id)).toBeNull();
    expect(await storedOf(stack, [clip.id])).toMatchObject([{ state: "ready", play: "failed" }]);
    expect(await knownOf(stack, scan)).toMatchObject([{ unread: false, denied: true }]);
    expect(await listedJob(scan.admin.signedIn.client, copy.lease.jobId)).toMatchObject({
      error: "Lar has no permission to read the video's file",
    });
    expect(await upsert(stack, scan, ["clip.mp4"])).toMatchObject({ value: { reading: 1 } });
    await finish(stack, scan.lease);
  });

  it("keeps what it read of a file closed since, until the file changes", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["a.jpg", "clip.mp4"]);

    const shown = await shownIn(scan);
    const photo = shown.find(({ kind }) => kind === "image") ?? never();
    const clip = shown.find(({ kind }) => kind === "video") ?? never();
    const ids = [photo.id, clip.id];

    /** Reads both photos, in however many jobs, as `reading` says. */
    const readBoth = async (reading: (id: Id<"photos">) => Parameters<typeof commit>[3]) => {
      await inOrder(ids, async (id) => {
        const [stored] = await storedOf(stack, [id]);

        if (stored?.batch === null) return;

        const job = await claimReading(stack, id);

        await inOrder(ids, (one) => commit(stack, job.lease, one, reading(one)));
        await finish(stack, job.lease);
      });
    };

    const files = ["a.jpg", "clip.mp4"];

    const seen = (id: Id<"photos">) =>
      ready(Date.UTC(2020, 0, 2), id === clip.id ? "video" : "image");

    const denied = [{ denied: true }, { denied: true }];
    const { client } = scan.admin.signedIn;

    const infoOf = () =>
      inOrder(ids, (photoId) => client.query(api.photos.assets.get, { photoId }));

    await readBoth(seen);

    // A full scan comes before the video's copy is made. Each file fails a try, then is closed.
    const [first] = await storedOf(stack, [photo.id]);

    await upsert(stack, scan, files, { reread: true });

    const failing = await claimReading(stack, photo.id);

    await inOrder(ids, (id) => commit(stack, failing.lease, id, { outcome: "failed" }));
    await finish(stack, failing.lease);
    await inOrder(ids, (id) => hurry(stack, id));
    await readBoth(() => ({ outcome: "denied" }));

    expect(await storedOf(stack, ids)).toMatchObject([
      { state: "ready", version: first?.version, batch: null, tries: 0, play: null },
      { state: "ready", batch: null, tries: 0, play: "failed" },
    ]);

    // Both files change and are read, so what is shown is of them as they are now.
    await upsert(stack, scan, files, { mtimeMs: JULY + 1 });
    await readBoth(seen);

    const [, copied] = await storedOf(stack, ids);

    const copy = await claimJob(
      stack,
      "photos.video",
      ({ photoId, version }) => isSame(photoId, clip.id) && version === copied?.version,
    );

    await settleCopy(stack, copy.lease, "made");

    const before = await infoOf();
    const stored = await storedOf(stack, ids);

    expect(before).toMatchObject([
      { camera: { make: "Test" }, takenFrom: "exif" },
      { camera: { make: "Test" }, takenFrom: "exif" },
    ]);

    // A full scan reads them all again, and may not.
    await upsert(stack, scan, files, { mtimeMs: JULY + 1, reread: true });
    await readBoth(() => ({ outcome: "denied" }));

    expect(await infoOf()).toEqual(before);
    expect(await storedOf(stack, ids)).toEqual(stored);
    expect(await knownOf(stack, scan)).toMatchObject(denied);

    // Both go away and come back closed: they return to the timeline, and no job reads them.
    await inOrder(files, (name) => vanish(stack, scan, name));

    expect(await upsert(stack, scan, files, { mtimeMs: JULY + 1, reread: true })).toMatchObject({
      value: { added: 2, reading: 0 },
    });
    expect(await infoOf()).toEqual(before);
    expect(await storedOf(stack, ids)).toEqual(stored);
    expect(await knownOf(stack, scan)).toMatchObject(denied);

    // They come back changed, and one that is read again meanwhile counts as changed still.
    await inOrder(files, (name) => vanish(stack, scan, name));

    expect(await upsert(stack, scan, files, { mtimeMs: JULY + 2 })).toMatchObject({
      value: { added: 2, reading: 2 },
    });
    await upsert(stack, scan, files, { mtimeMs: JULY + 2, reread: true });
    await readBoth(() => ({ outcome: "denied" }));

    expect(await storedOf(stack, ids)).toMatchObject([
      { state: "failed", version: null },
      { state: "failed", version: null, play: null },
    ]);
    expect(await knownOf(stack, scan)).toMatchObject(denied);
    await finish(stack, scan.lease);
  });

  it("makes no copy of a replaced video for the version it had", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["clip.mp4"]);

    const [clip = never()] = await shownIn(scan);
    const read = await claimReading(stack, clip.id);

    await commit(stack, read.lease, clip.id, ready(JULY, "video"));
    await finish(stack, read.lease);
    await upsert(stack, scan, ["clip.mp4"], { mtimeMs: JULY + 9 });

    const old = await claimJob(stack, "photos.video", ({ photoId }) => isSame(photoId, clip.id));

    expect(old.payload.version).toBe(photoVersion(read.payload.batch, read.lease.attempt));
    expect(await videoTarget(stack, old.lease)).toEqual({ outcome: "held", value: null });
    await settleCopy(stack, old.lease, "made");
    expect(await storedOf(stack, [clip.id])).toMatchObject([
      { state: "ready", version: old.payload.version, play: null },
    ]);
    await finish(stack, scan.lease);
  });

  it("gives a photo that vanished and returned as it was no new tries", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["bad.jpg"]);

    const [bad = never()] = await shownIn(scan);

    await failReading(stack, bad.id, 2);
    await vanish(stack, scan, "bad.jpg");
    await upsert(stack, scan, ["bad.jpg"]);
    expect(await storedOf(stack, [bad.id])).toMatchObject([{ state: "processing", tries: 2 }]);

    await vanish(stack, scan, "bad.jpg");
    await upsert(stack, scan, ["bad.jpg"], { mtimeMs: JULY + 9 });
    expect(await storedOf(stack, [bad.id])).toMatchObject([{ state: "processing", tries: 0 }]);
    await finish(stack, scan.lease);
  });

  it("stops a scan, and drops a reading, of a library that was deleted meanwhile", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);

    await upsert(stack, scan, ["a.jpg"]);

    const [photo = never()] = await shownIn(scan);
    const read = await claimReading(stack, photo.id);

    await scan.admin.signedIn.client.mutation(api.core.libraries.remove, {
      libraryId: scan.libraryId,
    });

    expect(await upsert(stack, scan, ["b.jpg"])).toEqual({ outcome: "canceled" });

    await eventually("the photo to be gone", async () =>
      (await storedOf(stack, [photo.id]))[0] === null ? true : null,
    );

    expect(await commit(stack, read.lease, photo.id, ready(JULY))).toEqual({
      outcome: "held",
      value: { taken: false },
    });
    await finish(stack, read.lease);
  });

  it("leaves out only the photos of a folder its library let go of", async () => {
    if (stack === undefined) return;
    const scan = await scanning(stack);
    const lost = ["l1.jpg", "l2.jpg", "l3.mp4"];
    const kept = ["k1.jpg", "k2.jpg", "k3.mp4"];

    await upsert(stack, scan, [
      ...lost.map((name) => `lost/${name}`),
      ...kept.map((name) => `kept/${name}`),
    ]);

    const shown = await Promise.all(
      (await shownIn(scan)).map(async ({ id }) => ({ id, name: await nameOf(scan, id) })),
    );

    const idsOf = (names: ReadonlyArray<string>) =>
      names.flatMap((name) => shown.filter((photo) => photo.name === name).map(({ id }) => id));

    const [lostA = never(), lostB = never(), lostClip = never()] = idsOf(lost);
    const [keptA = never(), keptB = never(), keptClip = never()] = idsOf(kept);
    const read = await claimReading(stack, keptA);

    await commit(stack, read.lease, keptClip, ready(JULY, "video"));
    await commit(stack, read.lease, lostClip, ready(JULY, "video"));

    // Without the purge that comes with it, which may take a while to get to these photos.
    await runFunction(
      stack,
      internal.movies.probe.setFolders,
      { libraryId: scan.libraryId, folders: [`${scan.folder}/kept`] },
      Schema.Null,
    );

    expect(await commit(stack, read.lease, lostA, ready(JULY))).toMatchObject({
      value: { taken: false },
    });
    expect(await commit(stack, read.lease, lostB, { outcome: "failed" })).toMatchObject({
      value: { taken: false },
    });
    expect(await commit(stack, read.lease, keptA, ready(JULY))).toMatchObject({
      value: { taken: true },
    });

    const copy = await claimJob(stack, "photos.video", ({ photoId }) => isSame(photoId, lostClip));

    expect(await videoTarget(stack, copy.lease)).toEqual({ outcome: "held", value: null });
    expect(await settleCopy(stack, copy.lease, "made")).toEqual({ outcome: "held", value: null });

    // The worker ends without a word of the other photo that is kept, and its job is gone.
    await finish(stack, read.lease, { outcome: "failed", error: "Stopped", retry: false });

    await sweepBatch(stack, read.payload.batch);

    const again = await claimReading(stack, keptB);

    expect(again.payload.photoIds).toEqual([keptB]);
    await commit(stack, again.lease, keptB, ready(JULY));
    await finish(stack, again.lease);

    expect(await storedOf(stack, [lostA, lostB, keptA, keptB])).toMatchObject([
      { state: "processing", batch: read.payload.batch, tries: 0 },
      { state: "processing", batch: read.payload.batch, tries: 0 },
      { state: "ready", batch: null },
      { state: "ready", batch: null },
    ]);
  });

  it("queues photos again whose job is gone, and deletes what no photo names", async () => {
    if (stack === undefined) return;
    const { photoIds, vaultId } = await uploaded(stack, ["a.jpg", "b.jpg"]);
    const [a = never(), b = never()] = photoIds;
    const job = await claimReading(stack, a);

    await commit(stack, job.lease, b, ready(JULY));
    // The worker ends without a word of the first photo, as after an internal error.
    await finish(stack, job.lease, { outcome: "failed", error: "Stopped", retry: false });

    await sweepBatch(stack, job.payload.batch);

    const again = await claimReading(stack, a);

    expect(again.payload.photoIds).toEqual([a]);

    // A photo deleted while a job reads it leaves nothing behind.
    await runFunction(
      stack,
      internal.photos.probe.drop,
      { place: vaultId, photoIds: [a] },
      Schema.Boolean,
    );

    expect(await toRead(stack, again.lease)).toEqual({
      outcome: "held",
      value: { photos: [], named: [], gone: [] },
    });

    expect(await commit(stack, again.lease, a, ready(JULY))).toMatchObject({
      value: { taken: false },
    });

    const garbage = await garbageOf(stack, a);

    expect(garbage.map(({ path }) => path)).toEqual([`derived/${a}`]);
    await patchByHand(
      stack,
      "photoGarbage",
      garbage.map(({ id }) => id),
      { at: 1 },
    );

    await runFunction(stack, internal.photos.leftovers.sweep, {}, Schema.Null);

    const sweep = await claimJob(stack, "photos.sweep", () => true);

    const due = await retrying(() =>
      runServer(
        stack,
        api.photos.garbage.due,
        { lease: sweep.lease, cursor: null },
        serverFunctions.photosGarbage.result,
      ),
    );

    if (due.outcome !== "held") throw new Error("The sweep lost its lease");

    expect(due.value.unused).toContainEqual({ id: garbage[0]?.id, path: `derived/${a}` });

    await retrying(() =>
      runServer(
        stack,
        api.photos.garbage.removed,
        { lease: sweep.lease, ids: garbage.map(({ id }) => id) },
        serverFunctions.photosGarbageRemoved.result,
      ),
    );

    expect(await garbageOf(stack, a)).toEqual([]);
    await finish(stack, sweep.lease);

    // What a job wrote for it since is no one's but the job's to delete.
    expect(await toRead(stack, again.lease)).toMatchObject({ value: { gone: [a] } });
    await finish(stack, again.lease);
  });

  it("tells admins nothing of a vault's photos, and of a library's only where they see it", async () => {
    if (stack === undefined) return;
    const admin = await member(stack, "jobs-admin", "admin");
    const { photoIds } = await uploaded(stack, ["secret-name.jpg"]);
    const [secret = never()] = photoIds;
    const theirs = await claimReading(stack, secret);
    const error = "secret-name.jpg at /data/photos/originals/x.jpg";

    await retrying(() =>
      runServer(
        stack,
        api.core.jobs.worker.report,
        { lease: theirs.lease, leaseMs: 60_000, message: error },
        Schema.Struct({ outcome: Schema.String }),
      ),
    );

    expect(await listedJob(admin.signedIn.client, theirs.lease.jobId)).toBeUndefined();

    await finish(stack, theirs.lease, { outcome: "failed", error, retry: false });

    expect(await listedJob(admin.signedIn.client, theirs.lease.jobId)).toBeUndefined();
    expect(await listedJob(admin.signedIn.client, theirs.lease.jobId, "failed")).toBeUndefined();

    const scan = await scanning(stack);

    await upsert(stack, scan, ["a.jpg"]);

    const [photo = never()] = await shownIn(scan);
    const shared = await claimReading(stack, photo.id);

    await finish(stack, shared.lease, { outcome: "failed", error: "A reason", retry: false });

    expect(await listedJob(scan.admin.signedIn.client, shared.lease.jobId)).toMatchObject({
      library: { libraryId: scan.libraryId, level: "manage" },
      error: "A reason",
    });

    // Nor does a page that is one short tell of a vault: the newest job shown comes first.
    await upsert(stack, scan, ["b.jpg"]);
    await uploaded(stack, ["newer.jpg"]);

    const newestOf = async (only: { readonly status?: "queued" }) =>
      (
        await scan.admin.signedIn.client.query(api.core.jobs.list, {
          paginationOpts: { numItems: 1, cursor: null },
          ...only,
        })
      ).page.length;

    await eventually("a full page of jobs", async () => ((await newestOf({})) === 1 ? true : null));
    await eventually("a full page of queued jobs", async () =>
      (await newestOf({ status: "queued" })) === 1 ? true : null,
    );

    // The library is its maker's alone until it is shared, admins included.
    expect(await listedJob(admin.signedIn.client, shared.lease.jobId)).toBeUndefined();
    await finish(stack, scan.lease);
  });
});
