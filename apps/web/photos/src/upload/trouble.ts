import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";

import { FileRefused } from "./file-refused";

/** Why a file was not uploaded, and what that means for the others. */
export interface Trouble {
  /** The reason, as a person reads it. */
  readonly why: string;
  /** Whether the same file may go through when it is tried again. */
  readonly again: boolean;
  /** Which files that wait would only meet the same: none, those at least as large, or all. */
  readonly meets: "none" | "larger" | "all";
}

/** The server ends most of its messages without a full stop. */
const asSentence = (words: string): string => (/[.!?]$/u.test(words) ? words : `${words}.`);

/** What the failure of one file means for it and for the others. */
export const troubleOf = (cause: unknown): Trouble => {
  if (cause instanceof FileRefused) return { why: cause.message, again: false, meets: "none" };

  // The session is over, or it goes on and could not be renewed, or the server lost its keys.
  if (isFailure(cause, "Unauthenticated")) {
    return {
      why: "The server doesn't take your sign-in. Try again, or sign in again.",
      again: true,
      meets: "all",
    };
  }

  if (isFailure(cause, "Forbidden")) {
    return { why: "You may not upload photos.", again: false, meets: "all" };
  }

  // Either twice, since such an upload starts again once by itself.
  if (isFailure(cause, "InvalidArgs") || isFailure(cause, "NotFound")) {
    return { why: "This file didn't arrive whole.", again: true, meets: "none" };
  }

  const why = asSentence(describeFailure(cause));

  // The server's disk has no room, which it may still have for a smaller file. A server that only
  // asks to wait is waited for, and is no failure.
  if (isFailure(cause, "RateLimited")) return { why, again: true, meets: "larger" };

  // The server is busy with this file, has too many unfinished ones, or the file doesn't fit in the
  // person's limit. The files after it may be the rest of an unfinished one, or there already.
  return { why, again: true, meets: isFailure(cause, "Conflict") ? "none" : "all" };
};
