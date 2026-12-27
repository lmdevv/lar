import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { FunctionArgs } from "convex/server";

import { api } from "../../convex/_generated/api";
import { retrying } from "../core/jobs/driver";
import type { Member } from "../devices";
import { runServer } from "../service";
import type { CoreStack } from "../stack-env";

/** The calls the media server's upload routes make to start an upload and to make a photo of it. */

const JULY = Date.UTC(2024, 6, 1);

/** More than any test's uploads are still to bring. */
const FREE = 1e18;

const { uploads } = api.photos;

/** The hash of a file no vault has. */
export const hashNow = (): string => crypto.randomUUID().replaceAll("-", "").padEnd(64, "0");

type Start = FunctionArgs<typeof uploads.start>;

/** Asks to start an upload of a new file, with what the server says of it and of the disk. */
export const start = (core: CoreStack, who: Member, given: Partial<Start> = {}) =>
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
export const begin = async (core: CoreStack, who: Member, given: Partial<Start> = {}) => {
  const started = await start(core, who, given);

  if (started.kind !== "send") throw new Error(`The core answered ${started.kind}`);

  return started.upload.uploadId;
};

type Checked = FunctionArgs<typeof uploads.commit>["checked"];

/** The server found the original of `uploadId` with all of its bytes, or without. */
export const foundAt = (uploadId: string, whole = true): Checked => ({ uploadId, whole });

/** Ends an upload whose bytes hash to `sha256`. */
export const commit = (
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
export const committed = async (...args: Parameters<typeof commit>) => {
  const done = await commit(...args);

  if (done.kind !== "done") throw new Error("The core asks for another look at the original");

  return done;
};
