/**
 * Whether `PHOTOS_DIR` is the folder the server keeps its photos in (ADR 0032). An empty mount point
 * reads as a folder whose originals are all lost: uploads would then "repair" photos whose originals
 * are on the disk that is not mounted, and the sweep would later delete those. So the server marks
 * the folder when it first uses one, the core keeps the mark, and photos are worked on only where
 * the two are the same.
 */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { Platform } from "@lar-media/sdk/effect";
import { Context, Effect, Layer, Schema, Semaphore } from "effect";

import type { JobFailed } from "../core/core-jobs.ts";
import * as CoreSession from "../core/core-session.ts";
import { backendFailure } from "../core/scan-calls.ts";
import * as PhotoStore from "./photo-store.ts";

/** `PHOTOS_DIR` is without the mark the core keeps, or has another. */
export class WrongPhotosFolder extends Schema.TaggedError<
  WrongPhotosFolder,
  { readonly brand: unique symbol }
>()("WrongPhotosFolder", {}) {
  override get message(): string {
    return "The server's photos folder is not the one it keeps photos in. Is its disk mounted?";
  }
}

/** The check of `PHOTOS_DIR`, asked before each use, since a disk comes and goes. */
export interface Interface {
  /** Fails unless the folder is the server's; the first one it ever uses becomes that. */
  readonly check: Effect.Effect<
    void,
    WrongPhotosFolder | PhotoStore.StoreError | Platform.PlatformError
  >;
  /** Whether a job may work in the folder now. */
  readonly usable: Effect.Effect<boolean, JobFailed>;
}

/** The check of `PHOTOS_DIR`. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PhotoMount",
) {}

const unusable = (error: WrongPhotosFolder | PhotoStore.StoreError) =>
  Effect.logWarning("PhotoMount.unusable").pipe(
    Effect.annotateLogs({ reason: error.message }),
    Effect.as(false),
  );

const make = Effect.gen(function* () {
  const { call } = yield* CoreSession.Service;
  const store = yield* PhotoStore.Service;
  const adopting = yield* Semaphore.make(1);

  /**
   * Marks the folder and has the core keep the mark. The mark is on the disk first: a server that
   * dies in between finds it there, where the core would otherwise wait for one nobody writes.
   */
  const adopt = adopting.withPermit(
    Effect.gen(function* () {
      const diskId = (yield* store.mark) ?? (yield* store.writeMark(crypto.randomUUID()));

      return (yield* call(serverFunctions.photosDiskKeep, { diskId })) === diskId;
    }),
  );

  const check = Effect.gen(function* () {
    const kept = yield* call(serverFunctions.photosDisk, {});
    const ours = yield* kept === null ? adopt : Effect.map(store.mark, (found) => found === kept);

    return ours ? undefined : yield* new WrongPhotosFolder();
  }).pipe(Effect.withSpan("PhotoMount.check"));

  return Service.of({
    check,
    usable: check.pipe(
      Effect.as(true),
      Effect.catchTags({
        WrongPhotosFolder: unusable,
        NotAPhotoFolder: unusable,
        PhotoStoreFailed: unusable,
      }),
      Effect.mapError(backendFailure),
    ),
  });
});

/** The check of `PHOTOS_DIR` against the core. */
export const layer: Layer.Layer<Service, never, CoreSession.Service | PhotoStore.Service> =
  Layer.effect(Service, make);
