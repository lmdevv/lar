/**
 * Uploads into a person's vault (ADR 0032): the bytes wait in `incoming`, and become an original
 * and a photo once all of them are there. The core says whose an upload is and what the vault has;
 * this says what is on the disk, and in which order both change, so that a server killed at any
 * point goes on from what it finds:
 *
 * - Each number of bytes it answers is safely on the disk. A request may bring any part of a file, also
 *   all of it, and is written in pieces: before each, the last one is flushed and the disk looked at.
 * - The original is in its place before the core has the photo. An original without a photo belongs
 *   to an upload that is still open, whose next chunk, or whose expiry, finishes it.
 * - The core has a photo only of bytes that are on the photos disk, whose mark is looked at again
 *   right before: a disk that goes away in the middle of a request leaves a folder that is not it.
 * - One request at a time writes or finishes an upload. This server is the only one (ADR 0014), so
 *   the locks are its own. Only a request of the same person that asks how far the upload is ends one
 *   that writes: its own client sends that when it lost the connection of the other.
 */
import { InvalidArgs } from "@lar-media/contracts/errors";
import type { UserId } from "@lar-media/contracts/ids";
import {
  UPLOAD_CHUNK_BYTES,
  type CheckedOriginal,
  type OriginalFile,
  type PhotoFile,
  type UploadCancel,
  type UploadDone,
  type UploadFile,
  type UploadProgress,
  type UploadStart,
} from "@lar-media/contracts/photo-uploads";
import { type Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import type { Platform } from "@lar-media/sdk/effect";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Schema,
  Semaphore,
  Stream,
} from "effect";

import * as CoreSession from "../core/core-session.ts";
import { leased } from "../core/scan-calls.ts";
import * as PhotoMount from "./photo-mount.ts";
import * as PhotoStore from "./photo-store.ts";

/** Another request is writing or finishing this upload. */
class UploadBusy extends Schema.TaggedError<UploadBusy, { readonly brand: unique symbol }>()(
  "UploadBusy",
  {},
) {
  override get message(): string {
    return "Another request is sending or finishing this upload";
  }
}

/** A chunk does not start where the server's bytes end. */
export class UploadMoved extends Schema.TaggedError<
  UploadMoved,
  { readonly brand: unique symbol }
>()("UploadMoved", { offset: Bytes }) {
  override get message(): string {
    return `The server has ${String(this.offset)} bytes of this file; go on from there`;
  }
}

/** The upload's client asked how far it is while this request sent bytes, which ends it. */
class UploadTaken extends Schema.TaggedError<UploadTaken, { readonly brand: unique symbol }>()(
  "UploadTaken",
  { offset: Bytes },
) {
  override get message(): string {
    return `Another request took this upload over at ${String(this.offset)} bytes; go on from there`;
  }
}

/** All bytes are there, and are not those the client hashed. */
class UploadDiffers extends Schema.TaggedError<UploadDiffers, { readonly brand: unique symbol }>()(
  "UploadDiffers",
  {},
) {
  override get message(): string {
    return "What arrived is not the file you named; send it again from the start";
  }
}

/** The disk has no room beyond what the server leaves free. */
class UploadsFull extends Schema.TaggedError<UploadsFull, { readonly brand: unique symbol }>()(
  "UploadsFull",
  {},
) {
  override get message(): string {
    return "The server's disk has no room for this file";
  }
}

/** Why an upload did not go on. */
export type UploadError =
  | PhotoMount.WrongPhotosFolder
  | PhotoStore.UploadsApart
  | UploadBusy
  | UploadMoved
  | UploadTaken
  | UploadDiffers
  | UploadsFull
  | InvalidArgs
  | PhotoStore.StoreError
  | Platform.PlatformError;

/** What a request brings of a file. */
interface Chunk<E> {
  /** Where its bytes start in the file. */
  readonly offset: number;
  readonly length: number;
  readonly bytes: Stream.Stream<Uint8Array, E>;
  /** Whether it says that its last byte is the file's last, which is refused when it is not. */
  readonly endsFile?: boolean;
  /** Whether one without bytes waits for the end of an upload that is being finished. */
  readonly waits?: boolean;
  /** Runs once the bytes are let in, before the first is read. Every other refusal comes before it. */
  readonly accepted?: Effect.Effect<void, E>;
  /** Hears each number of the file's bytes that is safely on the disk, as far as this finds out. */
  readonly reached?: (bytes: number) => void;
}

/** Uploads for callers whose session holds `photos:edit`. */
export interface Interface {
  /** Takes a file into the caller's vault, or finds it there. */
  readonly start: (userId: UserId, file: PhotoFile) => Effect.Effect<UploadStart, UploadError>;
  /**
   * Adds a chunk's bytes to the caller's upload, and finishes it when they are its last. One without
   * bytes answers how far it is, whatever its `offset` says, and finishes it when all are there.
   */
  readonly add: <E>(
    userId: UserId,
    uploadId: string,
    chunk: Chunk<E>,
  ) => Effect.Effect<UploadProgress, UploadError | E>;
  /**
   * How many bytes of the caller's upload are there, for a client that lost the connection it sent
   * them on. A request of theirs that still sends ends first, with what came of it.
   */
  readonly reached: (userId: UserId, uploadId: string) => Effect.Effect<Bytes, UploadError>;
  /**
   * Gives the caller's unfinished upload up: its room is free, and its bytes are gone. One that is
   * done stays so, and answers what it came to.
   */
  readonly cancel: (userId: UserId, uploadId: string) => Effect.Effect<UploadCancel, UploadError>;
  /** Finishes the expired uploads whose bytes are all there, and has the core forget the others. */
  readonly settleExpired: (
    lease: Lease,
  ) => Effect.Effect<void, Effect.Error<ReturnType<typeof leased>>>;
}

/** Uploads into people's vaults. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PhotoUploads",
) {}

/**
 * How long an original may be put in its place after the core said that its upload is there, without
 * asking again. An upload forgotten in between leaves its files on the core's list of unused ones,
 * which are deleted no sooner than `UNUSED_KEPT_MS`, so an original put there meanwhile goes too.
 */
const OPEN_FOR = Duration.minutes(1);

/** How often one finish looks at another original of the vault, each time that it changed meanwhile. */
const CHECKS_MAX = 5;

/**
 * How much of a request is written between two looks at the disk, each after a flush. This is what a
 * server that dies may lose of a request, and what one may write that the disk has no room for.
 */
const PIECE_BYTES = UPLOAD_CHUNK_BYTES;

/** How often a request that lasts tells the core that its upload is in use. */
const USED_EVERY = Duration.hours(1);

/** How long asking how far an upload is waits for the request that holds it to end, or finish it. */
const REACHED_WITHIN = Duration.seconds(20);

/** One request's hold on an upload. */
interface Hold {
  /** Completes to have a request that sends bytes end. */
  readonly taken: Deferred.Deferred<void>;
  /** Completes with the file's size once nothing ends the request any more, or null when it ended. */
  readonly passed: Deferred.Deferred<Bytes | null>;
  /** The file's size and what its upload comes to, once all bytes are there. */
  finishing: {
    readonly bytes: Bytes;
    readonly end: Deferred.Deferred<UploadDone, UploadError>;
  } | null;
}

/** An upload to finish, and when the core said that it is there. */
interface Opened {
  readonly upload: UploadFile;
  /** The original the vault has of the hash its client gave, as far as the core said. */
  readonly match: OriginalFile | null;
  readonly at: number;
}

/** What a client hears of an upload that is done. */
const doneOf = ({ kind, photoId, had, restored }: UploadDone): UploadDone => ({
  kind,
  photoId,
  had,
  restored,
});

const keyOf = (userId: UserId, uploadId: string): string => `${userId} ${uploadId}`;

const make = Effect.gen(function* () {
  const { call } = yield* CoreSession.Service;
  const store = yield* PhotoStore.Service;
  const mount = yield* PhotoMount.Service;
  const scope = yield* Effect.scope;

  const holds = new Map<string, Hold>();

  const take = (key: string) =>
    Effect.suspend(() => {
      if (holds.has(key)) return Effect.fail(new UploadBusy());

      const hold: Hold = {
        taken: Deferred.makeUnsafe(),
        passed: Deferred.makeUnsafe(),
        finishing: null,
      };

      holds.set(key, hold);

      return Effect.succeed(hold);
    });

  const release = (key: string, hold: Hold) =>
    Effect.suspend(() => {
      holds.delete(key);

      return Deferred.succeed(hold.passed, null);
    });

  /**
   * Runs `work` as the one request that writes, finishes, or gives up the person's upload. Someone
   * else who asks for it holds nothing up, and hears from the core that there is no such upload.
   */
  const alone = <A, E>(
    userId: UserId,
    uploadId: string,
    work: (hold: Hold) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | UploadBusy> => {
    const key = keyOf(userId, uploadId);

    return Effect.acquireUseRelease(take(key), work, (hold) => release(key, hold));
  };

  /**
   * As `alone`, for work that goes on without its client once it finishes the upload: hashing a long
   * video takes a while, so a client that leaves meanwhile finds it done. The work holds the upload
   * itself, so one whose client leaves before it begins never does.
   */
  const aloneToTheEnd = <A, E>(
    userId: UserId,
    uploadId: string,
    work: (hold: Hold) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | UploadBusy> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let holding: Hold | null = null;

        const working = yield* restore(
          alone(userId, uploadId, (hold) => {
            holding = hold;

            return work(hold);
          }),
        ).pipe(Effect.forkIn(scope));

        return yield* restore(Fiber.join(working)).pipe(
          Effect.onInterrupt(() => (holding?.finishing ? Effect.void : Fiber.interrupt(working))),
        );
      }),
    );

  /**
   * Held from a start's look at the disk to the core's answer to it, and while an upload is finished.
   * The core counts the room of the uploads that are open. One that ended in between would count
   * neither as open nor as bytes on the disk, and its room would be promised twice.
   */
  const roomCount = yield* Semaphore.make(1);

  /** Bytes still to be written of the chunks that are let in, to their ends. */
  let arriving = 0;

  /** Those of them in the pieces that are let in. */
  let letIn = 0;

  /** Every byte written since the server started. */
  let written = 0;

  /**
   * Looks at what the disk has beyond what is left free, and answers what is left of that when it is
   * asked. What was written since the look began may still count as free in it.
   */
  const room = Effect.gen(function* () {
    const before = written;
    const spare = yield* store.spare;

    return () => spare - (written - before);
  });

  /**
   * Adds a chunk to an upload that has `had` bytes, when the disk has room for all of it beside those
   * let in before. The disk may fill up while a long one is on its way, with files that are not
   * uploads, so each further piece needs room beside the other pieces too. The bytes that are left
   * free stay so, however many chunks there are.
   */
  const append = Effect.fnUntraced(function* <E>(
    userId: UserId,
    { uploadId, had, usedAt }: { uploadId: string; had: number; usedAt: number },
    { length, bytes, accepted = Effect.void, reached }: Chunk<E>,
  ) {
    const roomNow = yield* room;
    let rest = length;
    let piece = 0;
    let lastUsedAt = usedAt;

    /** Tells the core of a request that lasts, which would find its upload expired when it is cut. */
    const used = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      if (now - lastUsedAt < Duration.toMillis(USED_EVERY)) return;

      lastUsedAt = now;
      // What it answers, or that it does not, changes nothing for the bytes. The end asks again.
      yield* Effect.ignore(call(serverFunctions.photosUploadOpen, { userId, uploadId }));
    });

    const letInMore = (left: () => number, size: number) =>
      Effect.suspend(() => {
        if (size - piece > left() - letIn) return new UploadsFull();

        letIn += size - piece;
        piece = size;

        return Effect.void;
      });

    const nextPiece = Effect.fnUntraced(function* (least: number) {
      const has = had + length - rest;

      // Another folder in the place of this one, as when its disk went away, has other bytes.
      if ((yield* store.received(uploadId)) !== has) {
        return yield* new PhotoMount.WrongPhotosFolder();
      }

      reached?.(has);
      yield* used;

      return yield* letInMore(yield* room, Math.min(Math.max(PIECE_BYTES, least), rest));
    });

    return yield* Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (length > roomNow() - arriving) return new UploadsFull();

        arriving += length;

        return Effect.void;
      }),
      () =>
        letInMore(roomNow, Math.min(PIECE_BYTES, length)).pipe(
          Effect.andThen(accepted),
          Effect.andThen(
            store.append(
              uploadId,
              Stream.tap(bytes, (part) =>
                part.length > piece ? nextPiece(part.length) : Effect.void,
              ),
              (count) => {
                arriving -= count;
                letIn -= count;
                piece -= count;
                rest -= count;
                written += count;
              },
            ),
          ),
        ),
      () =>
        Effect.sync(() => {
          arriving -= rest;
          letIn -= piece;
        }),
    );
  });

  /** How many of an upload's bytes are there, in its original once that is in place. */
  const bytesOf = Effect.fnUntraced(function* (upload: UploadFile) {
    return (yield* store.isPlaced(upload))
      ? upload.bytes
      : Bytes.make(yield* store.received(upload.uploadId));
  });

  const startCall = (args: typeof serverFunctions.photosUploadStart.args.Type) =>
    call(serverFunctions.photosUploadStart, args);

  const start = Effect.fn("PhotoUploads.start")(function* (
    userId: UserId,
    { sha256: named, ...file }: PhotoFile,
  ) {
    yield* mount.check;

    const answer = yield* roomCount.withPermit(
      Effect.gen(function* () {
        const asked = { ...file, userId, sha256: named ?? null, ...(yield* store.roomForUploads) };

        const ask = Effect.fnUntraced(function* (
          found: CheckedOriginal | null,
          checksLeft: number,
        ): Effect.fn.Return<
          | Exclude<Effect.Success<ReturnType<typeof startCall>>, { readonly kind: "check" }>
          | Extract<UploadStart, { readonly kind: "have" }>,
          UploadError
        > {
          const said = yield* startCall({ ...asked, checked: found });

          if (said.kind !== "check") return said;

          if (checksLeft === 0) return yield* new UploadBusy();

          const whole = yield* store.isPlaced(said.match);

          return whole && said.settled
            ? { kind: "have", photoId: said.photoId, restored: false }
            : yield* ask({ uploadId: said.match.uploadId, whole }, checksLeft - 1);
        });

        return yield* ask(null, CHECKS_MAX);
      }),
    );

    if (answer.kind === "full") return yield* new UploadsFull();

    if (answer.kind === "have") return answer;

    return {
      kind: "send" as const,
      uploadId: answer.upload.uploadId,
      offset: yield* bytesOf(answer.upload),
      chunkBytes: Bytes.make(UPLOAD_CHUNK_BYTES),
    };
  });

  /** The hash of the whole file: of the original when a killed server left it without its photo. */
  const verified = Effect.fnUntraced(function* (upload: UploadFile) {
    const placed = yield* store.isPlaced(upload);

    const sha256 = yield* placed ? store.hashOfOriginal(upload) : store.hashOfPart(upload.uploadId);

    if (upload.sha256 !== null && sha256 !== upload.sha256) {
      yield* store.dropPart(upload.uploadId);

      return yield* new UploadDiffers();
    }

    return sha256;
  });

  /** Makes a photo of an upload whose bytes are all there. */
  const finish = Effect.fn("PhotoUploads.finish")(function* (
    userId: UserId,
    { upload, match: expected, at }: Opened,
  ) {
    const { uploadId } = upload;
    const sha256 = yield* verified(upload);

    /** Puts the original in its place, unless the upload is done or was forgotten meanwhile. */
    const place = Effect.gen(function* () {
      const since = (yield* Clock.currentTimeMillis) - at;

      if (since < 0 || since > Duration.toMillis(OPEN_FOR)) {
        const now = yield* call(serverFunctions.photosUploadOpen, { userId, uploadId });

        if (now.kind === "done") return doneOf(now);
      }

      yield* store.place(upload);

      return null;
    });

    /**
     * Has the core make the photo, given which original the vault has of these bytes. The upload's
     * own is in its place first, unless that one is whole. When the core knows another by then, all
     * of it is decided again.
     */
    const decide = Effect.fnUntraced(function* (
      match: OriginalFile | null,
      checksLeft: number,
    ): Effect.fn.Return<UploadDone, UploadError> {
      const whole = match !== null && (yield* store.isPlaced(match));

      if (!whole) {
        const done = yield* place;

        if (done !== null) return done;
      }

      // The mark first: the disk may have gone since the request began, or been away and be back,
      // and one of the two meets either.
      yield* mount.check;

      if (!(yield* store.isPlaced(whole ? match : upload))) {
        return yield* new PhotoMount.WrongPhotosFolder();
      }

      const answer = yield* call(serverFunctions.photosUploadCommit, {
        userId,
        uploadId,
        sha256,
        checked: match === null ? null : { uploadId: match.uploadId, whole },
      });

      if (answer.kind === "check") {
        return checksLeft === 0
          ? yield* new UploadBusy()
          : yield* decide(answer.match, checksLeft - 1);
      }

      // Only now: until the core answered, no photo was sure to have these bytes in another file.
      yield* store.dropPart(uploadId);

      return answer;
    });

    return yield* roomCount.withPermit(decide(expected, CHECKS_MAX));
  });

  /** Finishes the upload that `hold` holds, for whoever waits for its end as well. */
  const finishHeld = Effect.fnUntraced(function* (hold: Hold, userId: UserId, opened: Opened) {
    const end = Deferred.makeUnsafe<UploadDone, UploadError>();

    hold.finishing = { bytes: opened.upload.bytes, end };
    yield* Deferred.succeed(hold.passed, opened.upload.bytes);

    return yield* finish(userId, opened).pipe(Effect.onExit((exit) => Deferred.done(end, exit)));
  });

  /**
   * Writes a chunk that starts where the upload's `had` bytes end, and answers how many are there. One
   * whose client asked how far the upload is before the chunk was let in is not begun.
   */
  const write = Effect.fnUntraced(function* <E>(
    hold: Hold,
    userId: UserId,
    { upload, at }: Opened,
    had: Bytes,
    chunk: Chunk<E>,
  ) {
    const { uploadId } = upload;

    const { accepted: begin = Effect.void } = chunk;

    const accepted = Effect.gen(function* () {
      if (yield* Deferred.isDone(hold.taken)) return yield* new UploadTaken({ offset: had });

      return yield* begin;
    });

    const bytes = Stream.interruptWhen(chunk.bytes, Deferred.await(hold.taken));

    const untilTaken: Chunk<E | UploadTaken> = { ...chunk, accepted, bytes };

    yield* append(userId, { uploadId, had, usedAt: at }, untilTaken).pipe(
      Effect.tapError(() =>
        store.received(uploadId).pipe(
          Effect.map((has) => chunk.reached?.(has)),
          Effect.ignore,
        ),
      ),
    );

    const has = Bytes.make(yield* store.received(uploadId));

    chunk.reached?.(has);

    if (has === had + chunk.length) return has;

    return yield* (yield* Deferred.isDone(hold.taken))
      ? new UploadTaken({ offset: has })
      : new UploadMoved({ offset: has });
  });

  const addTo = Effect.fnUntraced(function* <E>(
    userId: UserId,
    uploadId: string,
    chunk: Chunk<E>,
  ): Effect.fn.Return<UploadProgress, UploadError | E> {
    const { offset, length, endsFile = false, waits = false, reached } = chunk;

    yield* mount.check;

    const finishing = holds.get(keyOf(userId, uploadId))?.finishing ?? null;

    if (waits && length === 0 && finishing !== null) {
      reached?.(finishing.bytes);

      return yield* Deferred.await(finishing.end);
    }

    return yield* aloneToTheEnd(userId, uploadId, (hold) =>
      Effect.gen(function* (): Effect.fn.Return<UploadProgress, UploadError | E> {
        const at = yield* Clock.currentTimeMillis;
        const found = yield* call(serverFunctions.photosUploadOpen, { userId, uploadId });

        if (found.kind === "done") {
          reached?.(found.bytes);

          return doneOf(found);
        }

        const { upload, match } = found;
        const had = yield* bytesOf(upload);
        const end = length === 0 ? had : had + length;

        reached?.(had);

        if (length > 0 && offset !== had) return yield* new UploadMoved({ offset: had });

        if (end > upload.bytes) {
          return yield* new InvalidArgs({
            message: `This file has ${String(upload.bytes)} bytes, and the chunk goes past them`,
          });
        }

        if (endsFile && end < upload.bytes) {
          return yield* new InvalidArgs({
            message: `This file has ${String(upload.bytes)} bytes, and the chunk ends it before them`,
          });
        }

        const opened: Opened = { upload, match, at };
        const has = length === 0 ? had : yield* write(hold, userId, opened, had, chunk);

        if (has < upload.bytes) return { kind: "more", offset: has };

        return yield* finishHeld(hold, userId, opened);
      }),
    );
  });

  const add: Interface["add"] = (userId, uploadId, chunk) =>
    addTo(userId, uploadId, chunk).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          // Its bytes are gone, and the file starts over.
          if (error instanceof UploadDiffers) chunk.reached?.(0);
        }),
      ),
      Effect.withSpan("PhotoUploads.add"),
    );

  const reached = Effect.fn("PhotoUploads.reached")(function* (userId: UserId, uploadId: string) {
    yield* mount.check;

    const key = keyOf(userId, uploadId);

    const ask = Effect.gen(function* () {
      for (;;) {
        const other = holds.get(key);

        if (other === undefined) {
          return yield* alone(userId, uploadId, () =>
            Effect.gen(function* () {
              const found = yield* call(serverFunctions.photosUploadOpen, { userId, uploadId });

              return found.kind === "done" ? found.bytes : yield* bytesOf(found.upload);
            }),
          );
        }

        if (other.finishing !== null) return other.finishing.bytes;

        yield* Deferred.succeed(other.taken, undefined);

        const all = yield* Deferred.await(other.passed);

        if (all !== null) return all;
      }
    });

    return yield* Effect.timeoutOrElse(ask, {
      duration: REACHED_WITHIN,
      orElse: () => Effect.fail(new UploadBusy()),
    });
  });

  const cancel = Effect.fn("PhotoUploads.cancel")(function* (userId: UserId, uploadId: string) {
    yield* mount.check;

    return yield* alone(userId, uploadId, () =>
      call(serverFunctions.photosUploadCancel, { userId, uploadId }).pipe(
        // Whatever it came to, its photo's bytes are among the originals.
        Effect.tap(() => store.dropPart(uploadId)),
      ),
    );
  });

  /** Finishes an expired upload whose bytes are all there, or has the core forget it. */
  const settleOne = Effect.fnUntraced(function* (lease: Lease, userId: UserId, opened: Opened) {
    const { upload } = opened;

    const finished = yield* alone(userId, upload.uploadId, (hold) =>
      Effect.flatMap(bytesOf(upload), (had) =>
        had === upload.bytes
          ? Effect.as(finishHeld(hold, userId, opened), true)
          : Effect.succeed(false),
      ),
    ).pipe(
      Effect.catchTag("UploadDiffers", () => Effect.succeed(false)),
      // An upload looks empty in a folder that is not the server's.
      Effect.tap((done) => (done ? Effect.void : mount.check)),
      // One it cannot settle now waits for the next sweep.
      Effect.catch((error) =>
        Effect.logWarning("PhotoUploads.not_settled").pipe(
          Effect.annotateLogs({ reason: error.name }),
          Effect.as(true),
        ),
      ),
    );

    if (!finished) {
      yield* leased(call(serverFunctions.photosUploadDrop, { lease, uploadId: upload.uploadId }));
    }
  });

  const settleExpired = Effect.fn("PhotoUploads.settleExpired")(function* (lease: Lease) {
    const before = EpochMillis.make(yield* Clock.currentTimeMillis);

    const pageAt = (cursor: string | null) =>
      leased(call(serverFunctions.photosUploadsDue, { lease, before, cursor }));

    let page = yield* pageAt(null);

    for (;;) {
      const at = yield* Clock.currentTimeMillis;

      yield* Effect.forEach(
        page.uploads,
        ({ userId, upload }) => settleOne(lease, userId, { upload, match: null, at }),
        { discard: true },
      );

      if (page.isDone) return;

      page = yield* pageAt(page.continueCursor);
    }
  });

  return Service.of({ start, add, reached, cancel, settleExpired });
});

/** Uploads into the vaults of `PHOTOS_DIR`. */
export const layer: Layer.Layer<
  Service,
  never,
  CoreSession.Service | PhotoStore.Service | PhotoMount.Service
> = Layer.effect(Service, make);
