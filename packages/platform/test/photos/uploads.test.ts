import { originalPath, partPath } from "@lar-media/contracts/photos";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { FunctionArgs } from "convex/server";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { insertByHand, patchByHand, runFunction } from "../admin";
import { retrying } from "../core/jobs/driver";
import { member, sharedAdmin } from "../devices";
import type { Member } from "../devices";
import { runServer } from "../service";
import { refusal } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { leftOf, makeVault, removeAccount, tallyOf } from "./seed";
import { claimJob, finish } from "./worker";
import type { PhotoLease } from "./worker";

const stack = coreStackFromEnvFile();

const JULY = Date.UTC(2024, 6, 1);

const HOUR_MS = 60 * 60 * 1000;

const DAY_MS = 24 * HOUR_MS;

/** More than any test's uploads are still to bring. */
const FREE = 1e18;

const { uploads } = api.photos;

const hashNow = (): string => crypto.randomUUID().replaceAll("-", "").padEnd(64, "0");

type Start = FunctionArgs<typeof uploads.start>;

const start = (core: CoreStack, who: Member, given: Partial<Start> = {}) =>
  retrying(() =>
    runServer(
      core,
      uploads.start,
      {
        userId: who.userId,
        name: "beach.jpg",
        bytes: 1000,
        sha256: null,
        modifiedAt: JULY,
        checked: null,
        free: FREE,
        parts: [],
        ...given,
      },
      serverFunctions.photosUploadStart.result,
    ),
  );

/** Starts an upload the core takes, and answers its ID. */
const begin = async (core: CoreStack, who: Member, given: Partial<Start> = {}) => {
  const started = await start(core, who, given);

  if (started.kind !== "send") throw new Error(`The core answered ${started.kind}`);

  return started.upload.uploadId;
};

const open = (core: CoreStack, who: Member, uploadId: string) =>
  retrying(() =>
    runServer(
      core,
      uploads.open,
      { userId: who.userId, uploadId },
      serverFunctions.photosUploadOpen.result,
    ),
  );

type Checked = FunctionArgs<typeof uploads.commit>["checked"];

/** The server found the original of `uploadId` with all of its bytes, or without. */
const foundAt = (uploadId: string, whole = true): Checked => ({ uploadId, whole });

const commit = (
  core: CoreStack,
  who: Member,
  uploadId: string,
  sha256: string,
  checked: Checked = null,
) =>
  retrying(() =>
    runServer(
      core,
      uploads.commit,
      { userId: who.userId, uploadId, sha256, checked },
      serverFunctions.photosUploadCommit.result,
    ),
  );

/** Commits an upload the core makes a photo of, or finds the photo of, and answers its receipt. */
const committed = async (...args: Parameters<typeof commit>) => {
  const done = await commit(...args);

  if (done.kind !== "done") throw new Error("The core asks for another look at the original");

  return done;
};

const cancel = (core: CoreStack, who: Member, uploadId: string) =>
  retrying(() =>
    runServer(
      core,
      uploads.cancel,
      { userId: who.userId, uploadId },
      serverFunctions.photosUploadCancel.result,
    ),
  );

/** The upload whose original the person's vault has of a hash; null for none. */
const originalOf = async (core: CoreStack, who: Member, sha256: string) => {
  const started = await start(core, who, { sha256, free: 0 });

  return started.kind === "check" ? started.match.uploadId : null;
};

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered this one as an upload's; `v.id("photoUploads")` checks it again when it is sent.
const isUploadId = (value: string): value is Id<"photoUploads"> => value !== "";

const uploadIdOf = (value: string): Id<"photoUploads"> => {
  if (!isUploadId(value)) throw new Error("An upload has an ID");

  return value;
};

/** Everything that waits to be deleted as the server's sweep reads it, and is let to do now. */
const sweep = async <A>(
  core: CoreStack,
  elapsed: ReadonlyArray<string>,
  use: (lease: PhotoLease, unused: ReadonlyArray<string>) => Promise<A>,
): Promise<A> => {
  await runFunction(
    core,
    internal.photos.probe.elapse,
    { uploadIds: elapsed.map(uploadIdOf) },
    Schema.Null,
  );
  await runFunction(core, internal.photos.leftovers.sweep, {}, Schema.Null);

  const { lease } = await claimJob(core, "photos.sweep", () => true);

  const paths = async (cursor: string | null): Promise<ReadonlyArray<string>> => {
    const due = await retrying(() =>
      runServer(
        core,
        api.photos.garbage.due,
        { lease, cursor },
        serverFunctions.photosGarbage.result,
      ),
    );

    if (due.outcome !== "held") throw new Error("The sweep lost its lease");

    const found = due.value.unused.map(({ path }) => path);

    return due.value.isDone ? found : [...found, ...(await paths(due.value.continueCursor))];
  };

  const answer = await use(lease, await paths(null));

  await finish(core, lease);

  return answer;
};

describe.skipIf(stack === undefined)("uploads", { timeout: 120_000 }, () => {
  it("makes one photo of an upload however often it is committed, and queues its reading", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "uploads");
    const sha256 = hashNow();
    const uploadId = await begin(stack, who, { sha256 });

    expect(await start(stack, who, { sha256 })).toMatchObject({
      kind: "send",
      upload: { uploadId },
    });

    const done = await committed(stack, who, uploadId, sha256);

    expect(done).toMatchObject({ kind: "done", had: false, restored: false });
    expect(await commit(stack, who, uploadId, sha256)).toEqual(done);
    expect(await open(stack, who, uploadId)).toEqual(done);
    expect(await originalOf(stack, who, sha256)).toBe(uploadId);

    const vaultId = await makeVault(stack, who.userId);
    const { kept, counted } = await tallyOf(stack, vaultId);

    expect(kept).toEqual(counted);
    expect(kept.bytes).toBe(1000);

    await claimJob(stack, "photos.ingest", ({ photoIds }) =>
      photoIds.some((id) => String(id) === String(done.photoId)),
    );
  });

  it("says nothing of a person's uploads or photos to another", async () => {
    if (stack === undefined) return;
    const [who, other] = await Promise.all([member(stack, "owner"), member(stack, "other")]);
    const sha256 = hashNow();
    const uploadId = await begin(stack, who, { sha256 });

    expect(await refusal(open(stack, other, uploadId))).toBe("not_found");
    expect(await refusal(commit(stack, other, uploadId, sha256))).toBe("not_found");
    expect(await refusal(cancel(stack, other, uploadId))).toBe("not_found");
    expect(await refusal(open(stack, other, "no such id"))).toBe("not_found");

    await commit(stack, who, uploadId, sha256);

    expect(await start(stack, other, { sha256, checked: foundAt(uploadId) })).toMatchObject({
      kind: "send",
    });
  });

  it("takes no more than the room there is beside every unfinished upload", async () => {
    if (stack === undefined) return;
    const [who, other] = await Promise.all([member(stack, "large"), member(stack, "small")]);
    const large = await begin(stack, who, { bytes: 1e15 });
    const one = { bytes: 1, sha256: hashNow() };
    const half = [{ uploadId: large, bytes: 5e14 }];

    // A part of no unfinished upload takes room, and is not the rest of anything.
    const leftover = [{ uploadId: "leftover1", bytes: 1e15 }];

    expect(await start(stack, other, { ...one, free: 1e15 })).toEqual({ kind: "full" });
    expect(await start(stack, other, { ...one, free: 1e15, parts: leftover })).toEqual({
      kind: "full",
    });
    expect(await start(stack, other, { ...one, free: 5e14, parts: half })).toEqual({
      kind: "full",
    });
    expect(await start(stack, other, { ...one, free: -1 })).toEqual({ kind: "full" });
    expect(await refusal(start(stack, other, { name: "notes.txt" }))).toBe("invalid_args");

    const taken = await start(stack, other, { ...one, free: 6e14, parts: half });

    expect(taken).toMatchObject({ kind: "send" });

    // One that goes on needs no room of its own, however little there is.
    expect(await start(stack, other, { ...one, free: 0 })).toEqual(taken);

    expect(await cancel(stack, who, large)).toEqual({ kind: "cancelled" });
    expect(await start(stack, other, { bytes: 1, free: 1e14 })).toMatchObject({ kind: "send" });
  });

  it("gives up an unfinished upload, whose files go, and never a photo", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "cancels");
    const vaultId = await makeVault(stack, who.userId);
    const [some, done] = [await begin(stack, who), await begin(stack, who)];
    const receipt = await committed(stack, who, done, hashNow());

    expect(await cancel(stack, who, some)).toEqual({ kind: "cancelled" });
    expect(await refusal(cancel(stack, who, some))).toBe("not_found");
    expect(await refusal(open(stack, who, some))).toBe("not_found");
    expect(await cancel(stack, who, done)).toEqual(receipt);

    await sweep(stack, [], async (_lease, unused) => {
      expect(unused).toEqual(
        expect.arrayContaining([
          partPath(some),
          originalPath({ vaultId, uploadId: some, name: "beach.jpg" }),
        ]),
      );
      expect(unused.filter((path) => path.includes(done))).toEqual([]);
    });
  });

  it("forgets an upload a day after its last use, and none that was used since", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "waits");
    const sha256 = hashNow();

    const [opened, started, left] = [
      await begin(stack, who),
      await begin(stack, who, { sha256 }),
      await begin(stack, who),
    ];

    const all = [opened, started, left];

    /** Runs the sweep's part for uploads as the server does: what is due, and what it lets go. */
    const settling = (elapsed: ReadonlyArray<string>, meanwhile: () => Promise<void>) =>
      sweep(stack, elapsed, async (lease) => {
        const mine = async (cursor: string | null): Promise<ReadonlyArray<string>> => {
          const due = await runServer(
            stack,
            uploads.due,
            { lease, before: Date.now(), cursor },
            serverFunctions.photosUploadsDue.result,
          );

          if (due.outcome !== "held") throw new Error("The sweep lost its lease");

          const here = due.value.uploads.flatMap(({ userId, upload }) =>
            String(userId) === String(who.userId) ? [upload.uploadId] : [],
          );

          return due.value.isDone ? here : [...here, ...(await mine(due.value.continueCursor))];
        };

        const due = await mine(null);

        await meanwhile();
        await inOrder(due, (uploadId) =>
          runServer(
            stack,
            uploads.drop,
            { lease, uploadId: uploadIdOf(uploadId) },
            serverFunctions.photosUploadDrop.result,
          ),
        );

        return due;
      });

    // Each use comes after the sweep read them as expired.
    const due = await settling(all, async () => {
      await open(stack, who, opened);
      await start(stack, who, { sha256 });
    });

    expect(new Set(due)).toEqual(new Set(all));
    expect(await refusal(open(stack, who, left))).toBe("not_found");

    // What is left of a file that is there for a day at least is not due.
    await patchByHand(stack, "photoUploads", [uploadIdOf(opened), uploadIdOf(started)], {
      expiresAt: Date.now() + DAY_MS - 60_000,
    });
    await open(stack, who, opened);
    await start(stack, who, { sha256 });

    const { waits } = await runFunction(
      stack,
      internal.photos.probe.waitsOf,
      { uploadIds: [uploadIdOf(opened), uploadIdOf(started)] },
      Schema.Struct({ waits: Schema.Array(Schema.Finite) }),
    );

    expect(waits.every((wait) => wait > DAY_MS && wait <= DAY_MS + HOUR_MS)).toBe(true);
  });

  it("never lists the files of an unfinished upload as unused", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "unfinished");
    const vaultId = await makeVault(stack, who.userId);
    const uploadId = await begin(stack, who);
    const mine = [partPath(uploadId), originalPath({ vaultId, uploadId, name: "beach.jpg" })];

    // As a restored backup may have it: an upload and the garbage of a time after it.
    await insertByHand(
      stack,
      "photoGarbage",
      mine.map((path) => ({ path, at: 1 })),
    );

    await sweep(stack, [], async (_lease, unused) => {
      expect(unused.filter((path) => mine.includes(path))).toEqual([]);
    });

    expect(await cancel(stack, who, uploadId)).toEqual({ kind: "cancelled" });

    await sweep(stack, [], async (_lease, unused) => {
      expect(unused).toEqual(expect.arrayContaining(mine));
    });
  });

  it("writes nothing while the server looked at an original the photo no longer has", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "changes");
    const vaultId = await makeVault(stack, who.userId);
    const sha256 = hashNow();

    const [first, again, later] = [
      await begin(stack, who),
      await begin(stack, who),
      await begin(stack, who),
    ];

    const { photoId } = await committed(stack, who, first, sha256);

    // Null: the server found no original at all, or knows of none.
    const { match } = await start(stack, who, { sha256 }).then((started) => {
      if (started.kind !== "check") throw new Error("The vault has a photo of the hash");

      expect(started).toMatchObject({ photoId, settled: true });

      return started;
    });

    expect(match).toEqual({ uploadId: first, vaultId, name: "beach.jpg", bytes: 1000 });
    expect(await commit(stack, who, again, sha256)).toEqual({ kind: "check", match });
    expect(await commit(stack, who, again, sha256, foundAt("another"))).toEqual({
      kind: "check",
      match,
    });
    expect(await start(stack, who, { sha256, checked: foundAt("another") })).toMatchObject({
      kind: "check",
    });
    expect(await open(stack, who, again)).toMatchObject({ kind: "open" });

    // The photo goes between the server's look at its whole original and the commit.
    await runFunction(
      stack,
      internal.photos.probe.replay,
      { place: vaultId, calls: [[{ kind: "purge", at: 0 }]] },
      Schema.Null,
    );

    expect(await commit(stack, who, again, sha256, foundAt(first))).toEqual({
      kind: "check",
      match: null,
    });

    const made = await committed(stack, who, again, sha256);

    expect(made).toMatchObject({ had: false });
    expect(made.photoId).not.toBe(photoId);
    expect(await originalOf(stack, who, sha256)).toBe(again);
    expect(await committed(stack, who, later, sha256, foundAt(again))).toMatchObject({
      photoId: made.photoId,
      had: true,
    });
  });

  it("bounds the unfinished uploads of one vault", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "many");
    const vaultId = await makeVault(stack, who.userId);

    await insertByHand(
      stack,
      "photoUploads",
      Array.from({ length: 100 }, () => ({
        vaultId,
        name: "a.jpg",
        bytes: 1,
        sha256: null,
        modifiedAt: JULY,
        expiresAt: Date.now() + 1e8,
        state: { kind: "open" as const },
      })),
    );

    expect(await refusal(start(stack, who))).toBe("conflict");
  });

  it("deletes the files of a copy and of a lost original, and never one a photo names", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "copies");
    const vaultId = await makeVault(stack, who.userId);
    const at = (uploadId: string) => originalPath({ vaultId, uploadId, name: "beach.jpg" });
    const sha256 = hashNow();

    const [first, copy, repair] = [
      await begin(stack, who),
      await begin(stack, who),
      await begin(stack, who),
    ];

    const { photoId } = await committed(stack, who, first, sha256);

    expect(await commit(stack, who, copy, sha256, foundAt(first))).toMatchObject({
      photoId,
      had: true,
    });

    // As a restored backup may have it: a photo and the garbage of a time after it.
    await insertByHand(stack, "photoGarbage", [{ path: at(first), at: 1 }]);

    await sweep(stack, [], async (_lease, unused) => {
      expect(unused).toEqual(expect.arrayContaining([partPath(copy), at(copy)]));
      expect(unused).not.toContain(at(first));
    });

    // The server did not find the first original whole, so the photo gets the new one.
    expect(await commit(stack, who, repair, sha256, foundAt(first, false))).toMatchObject({
      photoId,
      had: false,
    });
    expect(await originalOf(stack, who, sha256)).toBe(repair);
    expect((await tallyOf(stack, vaultId)).kept.bytes).toBe(1000);

    await sweep(stack, [], async (_lease, unused) => {
      expect(unused).toContain(at(first));
      expect(unused).not.toContain(at(repair));
    });
  });

  it("leaves a deleted account's originals and partial files to the sweep, and no row", async () => {
    if (stack === undefined) return;
    const admin = await sharedAdmin(stack);
    const who = await member(stack, "gone");
    const vaultId = await makeVault(stack, who.userId);
    const [kept, unfinished] = [await begin(stack, who), await begin(stack, who)];

    await commit(stack, who, kept, hashNow());
    await removeAccount(admin, who);

    expect(await leftOf(stack, vaultId, who.userId)).toMatchObject({
      place: false,
      photos: false,
      uploads: false,
    });

    await sweep(stack, [], async (_lease, unused) => {
      expect(unused).toEqual(
        expect.arrayContaining([
          originalPath({ vaultId, uploadId: kept, name: "beach.jpg" }),
          partPath(unfinished),
          originalPath({ vaultId, uploadId: unfinished, name: "beach.jpg" }),
        ]),
      );
    });
  });

  it("forgets the receipts that expired, and keeps their photos", async () => {
    if (stack === undefined) return;
    const who = await member(stack, "receipts");
    const [old, recent] = [await begin(stack, who), await begin(stack, who)];
    const [one, other] = [hashNow(), hashNow()];

    await commit(stack, who, old, one);
    await commit(stack, who, recent, other);
    await patchByHand(stack, "photoUploads", [uploadIdOf(old)], { expiresAt: 0 });
    await runFunction(stack, internal.photos.uploads.forget, {}, Schema.Null);

    expect(await refusal(open(stack, who, old))).toBe("not_found");
    expect(await open(stack, who, recent)).toMatchObject({ kind: "done" });
    expect(await originalOf(stack, who, one)).toBe(old);
  });

  it("keeps the mark of the first photos folder, until the owner starts a new one", async () => {
    if (stack === undefined) return;
    const kept = await runFunction(stack, internal.photos.probe.disk, {}, Schema.String);

    const keep = (diskId: string) =>
      runServer(stack, api.photos.disk.keep, { diskId }, serverFunctions.photosDiskKeep.result);

    const current = () =>
      runServer(stack, api.photos.disk.current, {}, serverFunctions.photosDisk.result);

    expect(await keep("another")).toBe(kept);
    expect(await current()).toBe(kept);

    await runFunction(stack, internal.photos.disk.startNew, {}, Schema.Null);
    expect(await current()).toBeNull();
    expect(await keep(kept)).toBe(kept);
    expect(await current()).toBe(kept);
  });
});
