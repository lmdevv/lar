import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { FunctionArgs } from "convex/server";

import { api } from "../../convex/_generated/api";
import { inOrder } from "../../convex/core/lib/inOrder";
import { retrying } from "../core/jobs/driver";
import type { Member } from "../devices";
import { runServer } from "../service";
import { refusal } from "../sign-in";
import type { CoreStack } from "../stack-env";

/** The calls the media server's upload routes make to start, end, and give up an upload. */

const JULY = Date.UTC(2024, 6, 1);

/** More than any test's uploads are still to bring. */
const FREE = 1e18;

const { uploads } = api.photos;

/** The hash of a file no vault has. */
export const hashNow = (): string => crypto.randomUUID().replaceAll("-", "").padEnd(64, "0");

type Start = FunctionArgs<typeof uploads.start>;

/** Who sends each upload the core took, until {@link giveUpStarted}. */
const started = new Map<string, Member>();

/** Asks to start an upload of a new file, with what the server says of it and of the disk. */
export const start = async (core: CoreStack, who: Member, given: Partial<Start> = {}) => {
  const answer = await retrying(() =>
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

  if (answer.kind === "send") started.set(answer.upload.uploadId, who);

  return answer;
};

/** Gives up an unfinished upload, or answers what it came to. */
export const cancel = (core: CoreStack, who: Member, uploadId: string) =>
  retrying(() =>
    runServer(
      core,
      uploads.cancel,
      { userId: who.userId, uploadId },
      serverFunctions.photosUploadCancel.result,
    ),
  );

/**
 * Gives up every upload the tests of a file started and left unfinished. The disk is shared by all
 * tests of a stack, and each unfinished upload holds its whole size of it for a day.
 */
export const giveUpStarted = async (core: CoreStack): Promise<void> => {
  const uploadsOf = [...started];

  started.clear();

  const ends = await inOrder(uploadsOf, ([uploadId, who]) => refusal(cancel(core, who, uploadId)));

  // One that was given up before, or went with its account, is no more.
  const stuck = ends.filter((end) => end !== "accepted" && end !== "not_found");

  if (stuck.length > 0) throw new Error(`Uploads are left on the stack: ${stuck.join(", ")}`);
};

/** Starts an upload the core takes, and answers its ID. */
export const begin = async (core: CoreStack, who: Member, given: Partial<Start> = {}) => {
  const answer = await start(core, who, given);

  if (answer.kind !== "send") throw new Error(`The core answered ${answer.kind}`);

  return answer.upload.uploadId;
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
