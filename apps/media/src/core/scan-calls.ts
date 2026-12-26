/**
 * What a job over a library's folders shares whatever its domain: the check of each folder, and the
 * core's lease-checked calls.
 */
import type { CallError } from "@lar-media/sdk/effect";
import { Effect, Predicate } from "effect";

import { openLibraryFolder } from "../library/library-folder.ts";
import * as CoreJobs from "./core-jobs.ts";
import { JobFailed } from "./core-jobs.ts";
import type { JobStopped } from "./core-jobs.ts";

/** A job's failure when the core did not answer a call, to be tried again. */
export const backendFailure = (error: CallError) =>
  new JobFailed({ message: error.message, retry: true });

/**
 * `openLibraryFolder` for a scan's job, whose failure on a folder it could not use leaves its library
 * as it was: tried again when the folder may come back, and not when the server may not use it.
 */
export const approveFolder = (folder: string) =>
  openLibraryFolder(folder).pipe(
    Effect.mapError(
      (error) =>
        new JobFailed({
          message: error.message,
          retry: !Predicate.isTagged(error, "LibraryRootNotApproved"),
        }),
    ),
  );

/** A lease-checked call's value while the lease holds, else why the job stops. */
export const leased = <Value>(
  answer: Effect.Effect<
    | { readonly outcome: "held"; readonly value: Value }
    | { readonly outcome: "canceled" }
    | { readonly outcome: "lost" },
    CallError
  >,
): Effect.Effect<Value, JobFailed | JobStopped> =>
  answer.pipe(Effect.mapError(backendFailure), Effect.flatMap(CoreJobs.held));

/** A page of the files the core lists for a scan, and where the next one starts. */
interface FilePage<File> {
  readonly files: ReadonlyArray<File>;
  readonly continueCursor: string;
  readonly isDone: boolean;
}

/** Every file of a list the core gives a page at a time; `pageAt` asks for the one at a cursor. */
export const everyFile = Effect.fnUntraced(function* <File, Failure>(
  pageAt: (cursor: string | null) => Effect.Effect<FilePage<File>, Failure>,
): Effect.fn.Return<ReadonlyArray<File>, Failure> {
  const files: Array<File> = [];
  let page = yield* pageAt(null);

  files.push(...page.files);

  while (!page.isDone) {
    page = yield* pageAt(page.continueCursor);
    files.push(...page.files);
  }

  return files;
});
