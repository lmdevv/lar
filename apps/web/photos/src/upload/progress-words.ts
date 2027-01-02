import { NOT_UPLOADED } from "@lar-media/photos-core/upload-words";

import type { Named, Progress } from "./uploads";

/** Files that were not uploaded for one reason. */
export interface Reason {
  readonly why: string;
  readonly names: ReadonlyArray<string>;
  /** How many more there are than are named; null when all are. */
  readonly more: string | null;
}

const reasonOf = (why: string, { count, names }: Named): Reason => ({
  why,
  names,
  more: count > names.length ? `and ${(count - names.length).toLocaleString()} more` : null,
});

/** The files that were not uploaded, by the reason. */
export const reasonsOf = ({
  failures,
  leftOut,
}: Pick<Progress, "failures" | "leftOut">): ReadonlyArray<Reason> => [
  ...failures.map((failure) => reasonOf(failure.why, failure)),
  ...(leftOut.count === 0 ? [] : [reasonOf(NOT_UPLOADED.kind, leftOut)]),
];
