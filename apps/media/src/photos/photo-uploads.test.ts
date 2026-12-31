import { createHash } from "node:crypto";
import { join } from "node:path";

import { NodeServices } from "@effect/platform-node";
import { describe, expect, layer } from "@effect/vitest";
import {
  PhotoFile,
  UPLOAD_CHUNK_BYTES,
  type UploadFile,
  type UploadProgress,
} from "@lar-media/contracts/photo-uploads";
import { DISK_MARK, originalPath, partPath } from "@lar-media/contracts/photos";
import { Lease } from "@lar-media/contracts/server-functions";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import { TransportError } from "@lar-media/sdk/effect";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";

import { testConfigLayer } from "../testing/test-config.ts";
import * as PhotoMount from "./photo-mount.ts";
import * as PhotoUploads from "./photo-uploads.ts";
import * as Disk from "./testing/disk.ts";
import { coreOver, DONE, newState, OWNER, storeOver, STRANGER } from "./testing/upload-core.ts";
import type { UploadState } from "./testing/upload-core.ts";

const LEASE: Lease = Schema.decodeSync(Lease)({ jobId: "job1", attempt: 1 });

const bytesOf = (text: string) => new TextEncoder().encode(text);

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

const made = <A>(work: () => Promise<A>): Effect.Effect<A> => Effect.promise(work);

/** The uploads of a server with a photos folder of its own, over the stand-in core `state`. */
const serverOver = Effect.fnUntraced(function* (state: UploadState) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "photo-uploads-" }));
  const photos = join(root, "photos");
  const core = yield* coreOver(state);

  const services = yield* Layer.build(
    PhotoUploads.layer.pipe(
      Layer.provide(PhotoMount.layer),
      Layer.provide(storeOver(state)),
      Layer.provide(core.layer),
      Layer.provide(testConfigLayer({ PHOTOS_DIR: photos })),
    ),
  );

  return {
    root,
    photos,
    uploads: Context.get(services, PhotoUploads.Service),
    partOf: ({ uploadId }: UploadFile) => join(photos, partPath(uploadId)),
    originalOf: (upload: UploadFile) => join(photos, originalPath(upload)),
  };
});

const fileOf = (uploadId: string, text: string, vaultId = "vault1"): UploadFile => ({
  uploadId,
  vaultId,
  name: "beach.jpg",
  bytes: Bytes.make(text.length),
  sha256: hashOf(text),
});

const chunk = (text: string, offset = 0) => ({
  offset,
  length: text.length,
  bytes: Stream.succeed(bytesOf(text)),
});

const NOTHING = chunk("");

/** The name of the error an upload does not go on for. */
const refusalOf = <A>(refused: Effect.Effect<A, PhotoUploads.UploadError>) =>
  Effect.map(Effect.flip(refused), ({ name }) => name);

const textOf = (path: string) =>
  made(async () => new TextDecoder().decode(await Disk.readBytes(path)));

const TEXT = "a photo of the beach";

/** One turn of the event loop, in which everything that waits for no one goes on. */
const turn = made(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    }),
);

const turns = (count: number) => Effect.forEach(Array.from({ length: count }), () => turn);

/**
 * Begins `asked` of the server, and goes on once it is past its look at the photos folder. The folder
 * is marked anew for that, which the core hears last; all that follows waits for nothing but the core
 * and other requests.
 */
const begun = Effect.fnUntraced(function* <A, E>(state: UploadState, asked: Effect.Effect<A, E>) {
  state.diskId = null;

  const asking = yield* Effect.forkChild(asked);

  const isMarked = () => state.diskId !== null;

  while (!isMarked()) yield* Effect.yieldNow;

  return asking;
});

/** The whole file in a chunk that takes `seconds`, below 0 for a clock that is set back. */
const slow = (seconds: number, meanwhile: () => void = () => undefined) => ({
  ...chunk(TEXT),
  bytes: Stream.fromEffect(
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => TestClock.setTime(now + seconds * 1000)),
      Effect.andThen(Effect.sync(meanwhile)),
      Effect.as(bytesOf(TEXT)),
    ),
  ),
});

describe("PhotoUploads", () => {
  layer(NodeServices.layer)((it) => {
    it.effect("keeps an original with all of its bytes, and replaces one cut short", () =>
      Effect.gen(function* () {
        const [whole, cut] = [fileOf("u1", TEXT), fileOf("u2", TEXT)];
        const state = newState({ uploads: [whole, cut] });
        const { uploads, partOf, originalOf } = yield* serverOver(state);

        // As a server leaves it that died between two steps, and as a restored folder may have it.
        yield* made(() => Disk.writeText(originalOf(whole), TEXT));
        yield* made(() => Disk.writeText(partOf(whole), "x".repeat(TEXT.length)));
        yield* made(() => Disk.writeText(originalOf(cut), TEXT.slice(0, 5)));

        expect(yield* uploads.add(OWNER, "u1", NOTHING)).toEqual(DONE);
        expect(yield* uploads.add(OWNER, "u2", NOTHING)).toEqual({ kind: "more", offset: 0 });
        expect(yield* uploads.add(OWNER, "u2", chunk(TEXT))).toEqual(DONE);

        for (const upload of [whole, cut]) {
          expect(yield* textOf(originalOf(upload))).toBe(TEXT);
          expect(yield* made(() => Disk.namesIn(partOf(upload), ".."))).toEqual([]);
        }
      }),
    );

    it.effect("keeps the bytes of a file the vault has until the core has settled it", () =>
      Effect.gen(function* () {
        const [had, again] = [fileOf("u1", TEXT), fileOf("u2", TEXT)];

        const state = newState({
          uploads: [again],
          match: had,
          before: {
            commit: new TransportError({
              operation: "photosUploadCommit",
              message: "Unreachable",
              cause: null,
            }),
          },
        });

        const { uploads, photos, partOf, originalOf } = yield* serverOver(state);

        yield* made(() => Disk.writeText(originalOf(had), TEXT));

        expect(yield* refusalOf(uploads.add(OWNER, "u2", chunk(TEXT)))).toBe("TransportError");
        expect(yield* textOf(partOf(again))).toBe(TEXT);

        state.before = {};

        expect(yield* uploads.add(OWNER, "u2", NOTHING)).toEqual({ ...DONE, had: true });
        expect(yield* made(() => Disk.namesIn(photos, "originals", "vault1"))).toEqual(["u1.jpg"]);
        expect(yield* made(() => Disk.namesIn(photos, "incoming"))).toEqual([]);
      }),
    );

    it.effect("puts an upload in its place when the photo it matched is gone by its end", () =>
      Effect.gen(function* () {
        const [had, again] = [fileOf("u1", TEXT), fileOf("u2", TEXT)];
        const state = newState({ uploads: [again], match: had });
        const { uploads, originalOf } = yield* serverOver(state);

        // The files of a photo that is gone stay for a while, so its original looks well.
        yield* made(() => Disk.writeText(originalOf(had), TEXT));

        const purged = Stream.fromEffect(
          Effect.sync(() => {
            state.match = null;

            return bytesOf(TEXT);
          }),
        );

        expect(yield* uploads.add(OWNER, "u2", { ...chunk(TEXT), bytes: purged })).toEqual(DONE);
        expect(state.commits).toEqual([{ uploadId: "u1", whole: true }, null]);
        expect(yield* textOf(originalOf(again))).toBe(TEXT);
      }),
    );

    it.effect("asks the core again for an upload it was told of more than a minute ago", () =>
      Effect.gen(function* () {
        const names = ["u1", "u2", "u3"];
        const state = newState({ uploads: names.map((name) => fileOf(name, TEXT)) });
        const { uploads, photos } = yield* serverOver(state);

        expect(yield* uploads.add(OWNER, "u1", slow(59))).toEqual(DONE);
        expect(state.opened).toBe(1);

        const settled = slow(61, () => state.done.add("u2"));

        expect(yield* uploads.add(OWNER, "u2", settled)).toEqual(DONE);
        expect(state.opened).toBe(3);
        expect(state.commits).toHaveLength(1);
        expect(yield* made(() => Disk.namesIn(photos, "originals", "vault1"))).toEqual(["u1.jpg"]);

        // A clock that was set back says nothing of how long ago it was.
        expect(yield* uploads.add(OWNER, "u3", slow(-1))).toEqual(DONE);
        expect(state.opened).toBe(5);
      }),
    );

    it.effect("lets one request at a time hold an upload, and a stranger never hear of it", () =>
      Effect.gen(function* () {
        const state = newState({ uploads: [fileOf("u1", TEXT)] });
        const { uploads, partOf } = yield* serverOver(state);
        const [held, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];

        const waiting = Stream.fromEffect(
          Deferred.succeed(held, undefined).pipe(
            Effect.andThen(Deferred.await(go)),
            Effect.as(bytesOf(TEXT.slice(0, 5))),
          ),
        );

        const first = yield* Effect.forkChild(
          uploads.add(OWNER, "u1", { offset: 0, length: 5, bytes: waiting }),
        );

        yield* Deferred.await(held);

        const others = yield* Effect.all([
          refusalOf(uploads.add(OWNER, "u1", chunk(TEXT.slice(0, 5)))),
          refusalOf(uploads.cancel(OWNER, "u1")),
          refusalOf(uploads.add(STRANGER, "u1", NOTHING)),
          refusalOf(uploads.cancel(STRANGER, "u1")),
        ]);

        expect(others).toEqual(["UploadBusy", "UploadBusy", "NotFound", "NotFound"]);

        yield* Deferred.succeed(go, undefined);
        expect(yield* Fiber.join(first)).toEqual({ kind: "more", offset: 5 });

        // Nor does a stranger who asks without end hold the owner up.
        const asking = yield* Effect.forkChild(
          Effect.forever(Effect.ignore(uploads.add(STRANGER, "u1", NOTHING))),
        );

        const own = yield* Effect.forEach(Array.from({ length: 20 }), () =>
          uploads.add(OWNER, "u1", NOTHING),
        );

        yield* Fiber.interrupt(asking);
        expect(own).toEqual(own.map(() => ({ kind: "more", offset: 5 })));
        expect(yield* textOf(partOf(fileOf("u1", TEXT)))).toBe(TEXT.slice(0, 5));
      }),
    );

    it.effect("lets go of an upload whose client leaves, however early", () =>
      Effect.gen(function* () {
        const state = newState({ uploads: [fileOf("u1", TEXT)] });
        const { uploads } = yield* serverOver(state);
        const ask = uploads.add(OWNER, "u1", NOTHING);

        yield* Effect.forEach(
          Array.from({ length: 40 }, (_, index) => index),
          Effect.fnUntraced(function* (steps) {
            // Work that is left running waits here for the core, and holds the upload.
            state.before = { open: Effect.never };

            const asking = yield* begun(state, ask);

            yield* Effect.forEach(Array.from({ length: steps }), () => Effect.yieldNow);
            yield* Fiber.interrupt(asking);
            yield* turns(2);
            state.before = {};
            expect(yield* ask, String(steps)).toEqual({ kind: "more", offset: 0 });
          }),
        );
      }),
    );

    it.effect("takes no byte of a request whose client asked how far it is before", () =>
      Effect.gen(function* () {
        const [held, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];

        const state = newState({
          uploads: [fileOf("u1", TEXT)],
          before: {
            open: Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(go))),
          },
        });

        const { uploads } = yield* serverOver(state);
        const seen: Array<string> = [];

        const sending = yield* Effect.forkChild(
          Effect.flip(
            uploads.add(OWNER, "u1", {
              ...chunk(TEXT),
              bytes: Stream.fromEffect(
                Effect.sync(() => {
                  seen.push("read");

                  return bytesOf(TEXT);
                }),
              ),
              accepted: Effect.sync(() => {
                seen.push("accepted");
              }),
            }),
          ),
        );

        yield* Deferred.await(held);

        const asking = yield* begun(state, uploads.reached(OWNER, "u1"));

        yield* turns(20);
        yield* Deferred.succeed(go, undefined);

        expect(yield* Fiber.join(sending)).toMatchObject({ name: "UploadTaken", offset: 0 });
        expect(yield* Fiber.join(asking)).toBe(0);
        expect(seen).toEqual([]);
      }),
    );

    it.effect("says how far an upload is as soon as it is being finished", () =>
      Effect.gen(function* () {
        const upload = fileOf("u1", TEXT);
        const [held, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const finished = yield* Deferred.make<void>();

        const state = newState({
          uploads: [upload],
          before: {
            open: Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(go))),
            commit: Deferred.await(finished),
          },
        });

        const { uploads, partOf } = yield* serverOver(state);

        yield* made(() => Disk.writeText(partOf(upload), TEXT));

        const finishing = yield* Effect.forkChild(uploads.add(OWNER, "u1", NOTHING));

        yield* Deferred.await(held);

        // It asks before the finish begins, and hears of it while the core still has to answer.
        const asking = yield* begun(state, uploads.reached(OWNER, "u1"));

        yield* turns(20);
        yield* Deferred.succeed(go, undefined);

        expect(yield* Fiber.join(asking)).toBe(TEXT.length);

        yield* Deferred.succeed(finished, undefined);
        expect(yield* Fiber.join(finishing)).toEqual(DONE);
      }),
    );

    it.effect("gives an upload up, with its bytes, once", () =>
      Effect.gen(function* () {
        const state = newState({ uploads: [fileOf("u1", TEXT)] });
        const { uploads, photos } = yield* serverOver(state);

        yield* uploads.add(OWNER, "u1", chunk(TEXT.slice(0, 5)));

        expect(yield* uploads.cancel(OWNER, "u1")).toEqual({ kind: "cancelled" });
        expect(yield* made(() => Disk.namesIn(photos, "incoming"))).toEqual([]);
        expect(yield* refusalOf(uploads.cancel(OWNER, "u1"))).toBe("NotFound");
      }),
    );

    it.effect("settles every expired upload it can, whatever stands in the way of another", () =>
      Effect.gen(function* () {
        const [stuck, whole, short, last] = [
          fileOf("u1", TEXT, "linked"),
          fileOf("u2", TEXT),
          fileOf("u3", TEXT),
          fileOf("u4", TEXT),
        ];

        const state = newState({
          uploads: [stuck, whole, short, last],
          due: [[stuck, whole], [short], [last]],
        });

        const { uploads, root, photos, partOf } = yield* serverOver(state);

        yield* made(async () => {
          await Disk.makeFolder(root, "outside");
          await Disk.makeFolder(photos, "originals");
          await Disk.linkTo(join(root, "outside"), join(photos, "originals", "linked"));
          await Disk.writeText(partOf(stuck), TEXT);
          await Disk.writeText(partOf(whole), TEXT);
          await Disk.writeText(partOf(short), TEXT.slice(0, 5));
          await Disk.writeText(partOf(last), TEXT);
        });

        yield* uploads.settleExpired(LEASE);

        expect([...state.done]).toEqual(["u2", "u4"]);
        expect(state.dropped).toEqual(["u3"]);
        expect(yield* made(() => Disk.namesIn(root, "outside"))).toEqual([]);
        expect(yield* textOf(partOf(stuck))).toBe(TEXT);
      }),
    );

    it.effect("marks the first folder it uses, and touches no other", () =>
      Effect.gen(function* () {
        const file = PhotoFile.make({
          name: "beach.jpg",
          bytes: Bytes.make(1),
          modifiedAt: EpochMillis.make(0),
        });

        const state = newState({ uploads: [fileOf("u1", TEXT)] });
        const { uploads, photos } = yield* serverOver(state);
        const mark = join(photos, DISK_MARK);

        yield* uploads.add(OWNER, "u1", chunk(TEXT.slice(0, 5)));

        expect((yield* textOf(mark)).trim()).toBe(state.diskId);

        // The disk is not mounted, then another one is: neither is marked or written to.
        const lookAt = Effect.fnUntraced(function* (text: string | null) {
          yield* made(async () => {
            await Disk.remove(photos);
            await Disk.makeFolder(photos);

            if (text !== null) await Disk.writeText(mark, text);
          });

          const refusals = yield* Effect.all([
            refusalOf(uploads.start(OWNER, file)),
            refusalOf(uploads.add(OWNER, "u1", chunk(TEXT))),
            refusalOf(uploads.cancel(OWNER, "u1")),
          ]);

          expect(refusals).toEqual(refusals.map(() => "WrongPhotosFolder"));
          expect(yield* made(() => Disk.namesIn(photos))).toEqual(text === null ? [] : [DISK_MARK]);
        });

        const { diskId } = state;

        yield* lookAt(null);
        yield* lookAt("");
        yield* lookAt(crypto.randomUUID());
        expect(state.diskId).toBe(diskId);

        yield* made(() => Disk.writeText(mark, `${diskId ?? ""}\n`));
        expect(yield* uploads.add(OWNER, "u1", NOTHING)).toEqual({ kind: "more", offset: 0 });
      }),
    );

    it.effect("keeps the mark of a folder the core knows nothing of", () =>
      Effect.gen(function* () {
        const state = newState({ uploads: [fileOf("u1", TEXT)] });
        const { uploads, photos } = yield* serverOver(state);
        const mark = crypto.randomUUID();

        yield* made(() => Disk.writeText(join(photos, DISK_MARK), mark));
        yield* uploads.add(OWNER, "u1", NOTHING);

        expect(state.diskId).toBe(mark);
        expect(yield* textOf(join(photos, DISK_MARK))).toBe(mark);
      }),
    );

    it.effect("makes no photo of bytes that did not go to the photos disk", () =>
      Effect.gen(function* () {
        const [old, again] = [fileOf("u1", TEXT), fileOf("u2", TEXT)];

        for (const comesBack of [false, true]) {
          const state = newState({ uploads: [again], match: old });
          const { uploads, photos, originalOf } = yield* serverOver(state);

          const mount = made(async () => {
            await Disk.remove(photos);
            await Disk.moveTo(`${photos} disk`, photos);
          });

          const unmount = made(async () => {
            await Disk.moveTo(photos, `${photos} disk`);
            await Disk.makeFolder(photos);
          });

          yield* made(() => Disk.writeText(originalOf(old), TEXT));
          yield* uploads.add(OWNER, "u2", NOTHING);

          // The disk goes after the first look at its mark, and is back at the second or is not.
          state.before.open = Effect.suspend(() => {
            state.before = comesBack ? { mark: mount } : {};

            return unmount;
          });

          expect(yield* refusalOf(uploads.add(OWNER, "u2", chunk(TEXT)))).toBe("WrongPhotosFolder");
          expect(state.commits).toEqual([]);

          state.before = {};

          if (!comesBack) yield* mount;

          expect(yield* textOf(originalOf(old))).toBe(TEXT);
          expect(yield* uploads.add(OWNER, "u2", chunk(TEXT))).toEqual({ ...DONE, had: true });
        }
      }),
    );

    it.effect("forgets no expired upload whose bytes may be on a disk that went away", () =>
      Effect.gen(function* () {
        const whole = fileOf("u1", TEXT);
        const state = newState({ uploads: [whole], due: [[whole]] });
        const { uploads, photos } = yield* serverOver(state);

        yield* uploads.add(OWNER, "u1", NOTHING);
        yield* made(async () => {
          await Disk.remove(photos);
          await Disk.makeFolder(photos);
        });
        yield* uploads.settleExpired(LEASE);

        expect(state).toMatchObject({ dropped: [], commits: [] });
      }),
    );

    it.effect("keeps room for the bytes of a chunk only until they are written", () =>
      Effect.gen(function* () {
        const state = newState({ uploads: ["u1", "u2", "u3"].map((name) => fileOf(name, TEXT)) });
        const { uploads } = yield* serverOver(state);
        const [written, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];

        const last = Stream.fromEffect(
          Deferred.succeed(written, undefined).pipe(
            Effect.andThen(Deferred.await(go)),
            Effect.as(bytesOf(TEXT.slice(15))),
          ),
        );

        const bytes = Stream.concat(Stream.succeed(bytesOf(TEXT.slice(0, 15))), last);
        const first = yield* Effect.forkChild(uploads.add(OWNER, "u1", { ...chunk(TEXT), bytes }));

        yield* Deferred.await(written);
        state.look = Effect.succeed(20 + 4);
        expect(yield* refusalOf(uploads.add(OWNER, "u2", chunk(TEXT)))).toBe("UploadsFull");
        state.look = Effect.succeed(20 + 5);
        expect(yield* uploads.add(OWNER, "u2", chunk(TEXT))).toEqual(DONE);
        yield* Fiber.interrupt(first);
        state.look = Effect.succeed(20);
        expect(yield* uploads.add(OWNER, "u3", chunk(TEXT))).toEqual(DONE);
      }),
    );

    it.effect("counts what was written while it looked at the disk", () =>
      Effect.gen(function* () {
        const state = newState({ uploads: [fileOf("u1", TEXT), fileOf("u2", TEXT)] });
        const { uploads } = yield* serverOver(state);
        const [held, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const [looking, seen] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];

        state.look = Effect.succeed(20);

        const first = yield* Effect.forkChild(
          uploads.add(OWNER, "u1", {
            ...chunk(TEXT.slice(0, 10)),
            bytes: Stream.fromEffect(
              Deferred.succeed(held, undefined).pipe(
                Effect.andThen(Deferred.await(go)),
                Effect.as(bytesOf(TEXT.slice(0, 10))),
              ),
            ),
          }),
        );

        yield* Deferred.await(held);

        // It finds what was free before the first one's bytes were there, and says so after.
        state.look = Deferred.succeed(looking, undefined).pipe(
          Effect.andThen(Deferred.await(seen)),
          Effect.as(20),
        );

        const second = yield* Effect.forkChild(
          refusalOf(uploads.add(OWNER, "u2", chunk(TEXT.slice(0, 15)))),
        );

        yield* Deferred.await(looking);
        yield* Deferred.succeed(go, undefined);
        expect(yield* Fiber.join(first)).toEqual({ kind: "more", offset: 10 });
        yield* Deferred.succeed(seen, undefined);
        expect(yield* Fiber.join(second)).toBe("UploadsFull");
      }),
    );

    it.effect("lets in each chunk that fits beside those let in, after one look at the disk", () =>
      Effect.gen(function* () {
        const texts = [TEXT.repeat(2), TEXT, TEXT];
        const state = newState({ uploads: texts.map((text, at) => fileOf(`u${at}`, text)) });
        const { uploads } = yield* serverOver(state);
        const allLook = yield* Deferred.make<void>();
        let looks = 0;

        // All of them see the same 20 bytes to spare before the first is judged.
        state.look = Effect.suspend(() => {
          looks += 1;

          return looks === texts.length ? Deferred.succeed(allLook, undefined) : Effect.void;
        }).pipe(Effect.andThen(Deferred.await(allLook)), Effect.as(20));

        const answers = yield* Effect.forEach(
          texts,
          (text, at) =>
            uploads
              .add(OWNER, `u${at}`, chunk(text))
              .pipe(Effect.match({ onFailure: ({ name }) => name, onSuccess: ({ kind }) => kind })),
          { concurrency: "unbounded" },
        );

        expect(answers.toSorted()).toEqual(["UploadsFull", "UploadsFull", "done"]);
        expect(answers[0]).toBe("UploadsFull");
        expect(looks).toBe(3);
      }),
    );

    it.effect(
      "lets a long chunk in only when all of it fits beside what the others still bring",
      () =>
        Effect.gen(function* () {
          const size = 2 * UPLOAD_CHUNK_BYTES;
          const text = "x".repeat(size);
          const state = newState({ uploads: ["u1", "u2"].map((name) => fileOf(name, text)) });
          const { uploads } = yield* serverOver(state);
          const letIn = yield* Deferred.make<void>();
          const started: Array<string> = [];

          const add = (name: string) =>
            uploads.add(OWNER, name, {
              offset: 0,
              length: size,
              bytes: Stream.never,
              accepted: Effect.suspend(() => {
                started.push(name);

                return Deferred.succeed(letIn, undefined);
              }),
            });

          state.look = Effect.succeed(2 * size - 1);

          const first = yield* Effect.forkChild(add("u1"));

          yield* Deferred.await(letIn);
          expect(yield* refusalOf(add("u2"))).toBe("UploadsFull");
          expect(started).toEqual(["u1"]);
          yield* Fiber.interrupt(first);
        }),
    );

    it.effect(
      "looks at the disk before each piece of a long chunk, and leaves room for the others",
      () =>
        Effect.gen(function* () {
          const size = 3 * UPLOAD_CHUNK_BYTES;
          const text = "x".repeat(size);
          const state = newState({ uploads: ["u1", "u2"].map((name) => fileOf(name, text)) });
          const { uploads, partOf } = yield* serverOver(state);
          const part = new Uint8Array(UPLOAD_CHUNK_BYTES).fill(120);
          const parts = ["u1", "u2"].map((name) => partOf(fileOf(name, text)));
          const disk = { spare: 2 * size };

          const sizes = made(() =>
            Promise.all(
              parts.map(
                async (path) => (await Disk.sizeAndTime(path).catch(() => ({ size: 0 }))).size,
              ),
            ),
          );

          const bothLook = yield* Deferred.make<void>();
          let looks = 0;

          // Both look before their first piece. Before the second, neither is told until both ask, so
          // both see the same room.
          state.look = Effect.suspend(() => {
            looks += 1;

            if (looks === 4) return Deferred.succeed(bothLook, undefined);

            return looks === 3 ? Deferred.await(bothLook) : Effect.void;
          }).pipe(
            Effect.andThen(sizes),
            Effect.map(([one = 0, other = 0]) => disk.spare - one - other),
          );

          const both = yield* Deferred.make<void>();
          let started = 0;

          const accepted = Effect.suspend(() => {
            started += 1;

            if (started < 2) return Effect.void;

            // Files that are no uploads take most of the disk while both are on their way: there is
            // room for three of their six pieces, and a bit.
            disk.spare = 3 * UPLOAD_CHUNK_BYTES + 1024 * 1024;

            return Deferred.succeed(both, undefined);
          }).pipe(Effect.andThen(Deferred.await(both)));

          const ends = yield* Effect.forEach(
            ["u1", "u2"],
            (name) => {
              const bytes = Stream.range(1, 3).pipe(
                Stream.map(() => part),
                Stream.tap(() => Effect.yieldNow),
              );

              return refusalOf(
                uploads.add(OWNER, name, { offset: 0, length: size, bytes, accepted }),
              );
            },
            { concurrency: "unbounded" },
          );

          expect(ends).toEqual(["UploadsFull", "UploadsFull"]);

          const kept = yield* sizes;

          // One had room for a second piece, and none was left for a third.
          expect(kept.toSorted((left, right) => left - right)).toEqual([
            UPLOAD_CHUNK_BYTES,
            2 * UPLOAD_CHUNK_BYTES,
          ]);
          expect(disk.spare - (kept[0] ?? 0) - (kept[1] ?? 0)).toBeGreaterThanOrEqual(0);
        }),
    );

    it.effect("writes no further into another folder that came in the place of its own", () =>
      Effect.gen(function* () {
        const text = "x".repeat(2 * UPLOAD_CHUNK_BYTES);
        const state = newState({ uploads: [fileOf("u1", text)] });
        const { uploads, photos, partOf } = yield* serverOver(state);
        const half = bytesOf(text.slice(UPLOAD_CHUNK_BYTES));

        const swapped = Stream.fromEffect(
          made(async () => {
            await Disk.moveTo(photos, `${photos} disk`);
            await Disk.makeFolder(photos);

            return half;
          }),
        );

        const bytes = Stream.concat(Stream.succeed(half), swapped);

        expect(yield* refusalOf(uploads.add(OWNER, "u1", { ...chunk(text), bytes }))).toBe(
          "WrongPhotosFolder",
        );
        expect(yield* made(() => Disk.namesIn(partOf(fileOf("u1", text)), ".."))).toEqual([]);
      }),
    );

    it.effect("tells the core once an hour of a request that lasts", () =>
      Effect.gen(function* () {
        const text = "x".repeat(4 * UPLOAD_CHUNK_BYTES);

        const state = newState({
          uploads: [fileOf("u1", text)],
          before: {
            open: Effect.sync(() => {
              told.push(minutes);

              // The core cannot be reached the second time, which stops no bytes.
              return told.length;
            }).pipe(
              Effect.flatMap((calls) =>
                calls === 2
                  ? new TransportError({
                      operation: "photosUploadOpen",
                      message: "Unreachable",
                      cause: null,
                    })
                  : Effect.void,
              ),
            ),
          },
        });

        const { uploads } = yield* serverOver(state);
        const part = new Uint8Array(UPLOAD_CHUNK_BYTES).fill(120);
        const told: Array<number> = [];
        const waits = [61, 59, 2];
        let minutes = 0;

        // The disk is looked at before each piece, after the core was told.
        state.look = Effect.suspend(() => {
          const wait = waits.shift() ?? 0;

          minutes += wait;

          return Effect.as(TestClock.adjust(Duration.minutes(wait)), 2 * text.length);
        });

        const bytes = Stream.fromIterable([part, part, part, part]);

        expect(yield* uploads.add(OWNER, "u1", { ...chunk(text), bytes })).toEqual(DONE);
        // At its start, then once an hour, and again before the original is placed.
        expect(told).toEqual([0, 61, 122, 122]);
      }),
    );

    it.effect("finishes no upload between a look at the disk's room and the core's answer", () =>
      Effect.gen(function* () {
        const upload = fileOf("u1", TEXT);
        const state = newState({ uploads: [upload] });
        const { uploads, partOf } = yield* serverOver(state);

        const adding =
          yield* Deferred.make<Fiber.Fiber<UploadProgress, PhotoUploads.UploadError>>();

        state.before.start = Effect.gen(function* () {
          yield* Deferred.succeed(
            adding,
            yield* Effect.forkDetach(uploads.add(OWNER, "u1", chunk(TEXT))),
          );

          yield* made(() =>
            vi.waitFor(async () =>
              expect((await Disk.sizeAndTime(partOf(upload))).size).toBe(TEXT.length),
            ),
          );
          yield* made(() => new Promise((done) => setTimeout(done, 100)));
          expect(state.commits).toEqual([]);
        });

        yield* uploads.start(OWNER, {
          name: "sea.jpg",
          bytes: Bytes.make(1),
          modifiedAt: EpochMillis.make(0),
        });

        expect(yield* Fiber.join(yield* Deferred.await(adding))).toEqual(DONE);
        expect(state.commits).toEqual([null]);
      }),
    );
  });
});
