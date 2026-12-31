/** A stand-in for the core's upload functions, for tests of the server's half of an upload. */
import { NotFound } from "@lar-media/contracts/errors";
import { PhotoId, UserId } from "@lar-media/contracts/ids";
import type { OriginalFile, UploadFile } from "@lar-media/contracts/photo-uploads";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { TransportError } from "@lar-media/sdk/effect";
import { Effect, Layer } from "effect";

import { makeFakeCore, reply } from "../../testing/fake-core.ts";
import type { Replier } from "../../testing/fake-core.ts";
import * as PhotoStore from "../photo-store.ts";

/** Whose uploads the stand-in core has. */
export const OWNER = UserId.make("owner1");

/** Someone it has none of. */
export const STRANGER = UserId.make("stranger1");

/** What the core answers of an upload that is done. */
export const DONE = {
  kind: "done" as const,
  photoId: PhotoId.make("photo1"),
  had: false,
  restored: false,
};

type CommitArgs = typeof serverFunctions.photosUploadCommit.args.Type;

/** What the stand-in core knows of uploads, and what it was asked. */
export interface UploadState {
  diskId: string | null;
  /** The owner's unfinished uploads. */
  uploads: ReadonlyArray<UploadFile>;
  /** The original the owner's vault has of any hash. */
  match: OriginalFile | null;
  /** What runs before the core answers. */
  before: Partial<
    Record<"start" | "open" | "commit" | "mark", Effect.Effect<void, TransportError>>
  >;
  /** The expired uploads, a page each. */
  due: ReadonlyArray<ReadonlyArray<UploadFile>>;
  readonly done: Set<string>;
  readonly commits: Array<CommitArgs["checked"]>;
  readonly dropped: Array<string>;
  /** A look at the disk's bytes to spare instead of a real one, or null. */
  look: Effect.Effect<number> | null;
  opened: number;
}

/** A core that knows of no upload, but for what is `known`. */
export const newState = (known: Partial<UploadState> = {}): UploadState => ({
  diskId: null,
  uploads: [],
  match: null,
  before: {},
  due: [],
  done: new Set(),
  commits: [],
  dropped: [],
  look: null,
  opened: 0,
  ...known,
});

const unknown = new NotFound({ message: "No such upload" });

/** The core session over `state`, which answers `others` as well. */
export const coreOver = (state: UploadState, others: ReadonlyArray<Replier> = []) => {
  const uploadOf = (userId: UserId, uploadId: string) =>
    Effect.suspend(() => {
      const upload = state.uploads.find((each) => each.uploadId === uploadId);

      return userId === OWNER && upload !== undefined ? Effect.succeed(upload) : unknown;
    });

  const before = (what: keyof UploadState["before"]) =>
    Effect.suspend(() => state.before[what] ?? Effect.void);

  return makeFakeCore([
    ...others,
    reply(serverFunctions.photosDisk, () => Effect.map(before("mark"), () => state.diskId)),
    reply(serverFunctions.photosDiskKeep, ({ diskId }) =>
      Effect.sync(() => (state.diskId ??= diskId)),
    ),
    reply(serverFunctions.photosUploadStart, () =>
      Effect.as(before("start"), {
        kind: "have" as const,
        photoId: DONE.photoId,
        restored: false,
      }),
    ),
    reply(serverFunctions.photosUploadOpen, ({ userId, uploadId }) =>
      Effect.map(Effect.andThen(before("open"), uploadOf(userId, uploadId)), (upload) => {
        state.opened += 1;

        return state.done.has(uploadId)
          ? { ...DONE, bytes: upload.bytes }
          : { kind: "open" as const, upload, match: state.match };
      }),
    ),
    reply(serverFunctions.photosUploadCommit, ({ userId, uploadId, checked }) =>
      Effect.gen(function* () {
        yield* uploadOf(userId, uploadId);
        yield* before("commit");
        state.commits.push(checked);

        if ((checked?.uploadId ?? null) !== (state.match?.uploadId ?? null)) {
          return { kind: "check" as const, match: state.match };
        }

        state.done.add(uploadId);

        return { ...DONE, had: checked?.whole === true };
      }),
    ),
    reply(serverFunctions.photosUploadCancel, ({ userId, uploadId }) =>
      Effect.map(uploadOf(userId, uploadId), () => {
        state.uploads = state.uploads.filter((each) => each.uploadId !== uploadId);

        return { kind: "cancelled" as const };
      }),
    ),
    reply(serverFunctions.photosUploadsDue, ({ cursor }) =>
      Effect.sync(() => {
        const at = Number(cursor ?? "0");

        return {
          outcome: "held" as const,
          value: {
            uploads: (state.due[at] ?? []).map((upload) => ({ userId: OWNER, upload })),
            continueCursor: String(at + 1),
            isDone: at + 1 >= state.due.length,
          },
        };
      }),
    ),
    reply(serverFunctions.photosUploadDrop, ({ uploadId }) =>
      Effect.sync(() => {
        state.dropped.push(uploadId);

        return { outcome: "held" as const, value: null };
      }),
    ),
  ]);
};

/** The photos folder, on a disk with as many bytes to spare as `state` says. */
export const storeOver = (state: UploadState) =>
  Layer.effect(
    PhotoStore.Service,
    Effect.map(PhotoStore.Service, (store) => ({
      ...store,
      spare: Effect.suspend(() => state.look ?? store.spare),
    })),
  ).pipe(Layer.provide(PhotoStore.layer));
