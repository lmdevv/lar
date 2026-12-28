import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { CoreJobKind, CoreJobPayload, Lease } from "@lar-media/contracts/server-functions";
import type { FunctionArgs } from "convex/server";
import { Schema } from "effect";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { runFunction } from "../admin";
import { eventually, retrying } from "../core/jobs/driver";
import { runServer } from "../service";
import type { CoreStack } from "../stack-env";

/**
 * The photo jobs' calls as the media server makes them, each answer decoded by the schema the
 * server decodes it with, so the two sides cannot disagree about one.
 */

type PhotoJobKind = Exclude<Extract<CoreJobKind, `photos.${string}`>, "photos.scan">;

type PayloadOf<Kind extends CoreJobKind> = Extract<CoreJobPayload, { readonly kind: Kind }>;

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered this one as a job it leased; `v.id("jobs")` checks it again when a test sends it.
const isJobId = (value: string): value is Id<"jobs"> => value !== "";

/** A lease as the stack's functions take it. */
export interface PhotoLease {
  readonly jobId: Id<"jobs">;
  readonly attempt: number;
}

const leaseOf = ({ jobId, attempt }: Lease): PhotoLease => {
  if (!isJobId(jobId)) throw new Error("A lease names its job");

  return { jobId, attempt };
};

export interface PhotoJob<Kind extends PhotoJobKind> {
  readonly lease: PhotoLease;
  readonly payload: PayloadOf<Kind>;
}

const LEASE_MS = 60_000;

const { photos } = api;

export const finish = (
  stack: CoreStack,
  lease: PhotoLease,
  end: FunctionArgs<typeof api.core.jobs.worker.finish>["end"] = { outcome: "succeeded" },
) =>
  retrying(() =>
    runServer(
      stack,
      api.core.jobs.worker.finish,
      { lease, end },
      Schema.Struct({ outcome: Schema.String }),
    ),
  );

// SAFETY: a type predicate, not checked by the compiler. A payload is a union tagged by `kind`.
const isOf =
  <Kind extends PhotoJobKind>(kind: Kind) =>
  (payload: CoreJobPayload): payload is PayloadOf<Kind> =>
    payload.kind === kind;

/** Claims jobs of `kind` until one is `mine`, ending the others, which other tests left. */
export const claimJob = <Kind extends PhotoJobKind>(
  stack: CoreStack,
  kind: Kind,
  mine: (payload: PayloadOf<Kind>) => boolean,
  leaseMs = LEASE_MS,
): Promise<PhotoJob<Kind>> => {
  const next = async (): Promise<PhotoJob<Kind> | null> => {
    const claim = await retrying(() =>
      runServer(
        stack,
        api.core.jobs.worker.claim,
        { kinds: [kind], workerId: "photos-test", leaseMs },
        serverFunctions.jobsClaim.result,
      ),
    );

    if (claim.outcome === "idle" || !isOf(kind)(claim.payload)) return null;

    const job = { lease: leaseOf(claim.lease), payload: claim.payload };

    if (mine(job.payload)) return job;

    await finish(stack, job.lease);

    return next();
  };

  return eventually(`a claim of my ${kind} job`, next, 60_000);
};

/** Whether an id the server's schemas decoded is the one a test holds, which they type apart. */
export const isSame = (decoded: string, held: string): boolean => decoded === held;

/** Claims the job that is to read `photoId`. */
export const claimReading = (stack: CoreStack, photoId: Id<"photos">, leaseMs?: number) =>
  claimJob(
    stack,
    "photos.ingest",
    (payload) => payload.photoIds.some((id) => isSame(id, photoId)),
    leaseMs,
  );

export const toRead = (stack: CoreStack, lease: PhotoLease) =>
  retrying(() =>
    runServer(stack, photos.ingest.target, { lease }, serverFunctions.photosToRead.result),
  );

type Reading = FunctionArgs<typeof photos.ingest.commit>["reading"];

export const commit = (
  stack: CoreStack,
  lease: PhotoLease,
  photoId: Id<"photos">,
  reading: Reading,
) =>
  retrying(() =>
    runServer(
      stack,
      photos.ingest.commit,
      { lease, photoId, reading },
      serverFunctions.photosCommit.result,
    ),
  );

/** A photo read as taken at `takenAt`, by a camera that says where; `liveId` joins a Live Photo. */
export const ready = (
  takenAt: number,
  kind: "image" | "video" = "image",
  liveId: string | null = null,
  size: { readonly width: number; readonly height: number } = { width: 400, height: 300 },
): Reading => ({
  outcome: "ready",
  facts: {
    kind,
    takenAt,
    takenOffset: 60,
    takenFrom: "exif",
    ...size,
    durationMs: kind === "video" ? 2000 : null,
    blur: "3OcRJYB4d3h/iIeHeEh3eIhw+j2w",
    camera: { make: "Test", model: "Camera", lens: null },
    position: { lat: 59.9, lng: 10.7 },
    liveId,
  },
});

/** What each photo waits for and shows; null for one that is gone. */
export const storedOf = (stack: CoreStack, photoIds: ReadonlyArray<Id<"photos">>) =>
  runFunction(
    stack,
    internal.photos.probe.stored,
    { photoIds: [...photoIds] },
    Schema.Array(
      Schema.NullOr(
        Schema.Struct({
          shelf: Schema.String,
          state: Schema.String,
          version: Schema.NullOr(Schema.String),
          batch: Schema.NullOr(Schema.String),
          tries: Schema.Finite,
          play: Schema.NullOr(Schema.String),
        }),
      ),
    ),
  );

/** Lets a photo's next try begin now, and answers how many ms more it was to wait; null for none. */
export const hurry = (stack: CoreStack, photoId: Id<"photos">) =>
  runFunction(stack, internal.photos.probe.hurry, { photoId }, Schema.NullOr(Schema.Finite));

/** Every file the held sweep is to delete, over as many pages as it takes. */
export const unusedFiles = async (
  stack: CoreStack,
  lease: PhotoLease,
  cursor: string | null = null,
): Promise<ReadonlyArray<{ readonly id: string; readonly path: string }>> => {
  const due = await retrying(() =>
    runServer(stack, photos.garbage.due, { lease, cursor }, serverFunctions.photosGarbage.result),
  );

  if (due.outcome !== "held") throw new Error("The sweep lost its lease");

  const { unused, isDone, continueCursor } = due.value;

  return isDone ? unused : [...unused, ...(await unusedFiles(stack, lease, continueCursor))];
};

/** The video the held job is to copy, or null when it has nothing to do. */
export const videoTarget = (stack: CoreStack, lease: PhotoLease) =>
  retrying(() =>
    runServer(stack, photos.video.target, { lease }, serverFunctions.photosVideoTarget.result),
  );

/** Ends the held job with what came of its copy. */
export const settleCopy = (
  stack: CoreStack,
  lease: PhotoLease,
  copy: FunctionArgs<typeof photos.video.settle>["copy"],
) =>
  retrying(() =>
    runServer(
      stack,
      photos.video.settle,
      { lease, copy },
      serverFunctions.photosVideoSettle.result,
    ),
  );
