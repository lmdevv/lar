/** How uploads go, in the numbers that are said of them. A client counts more beside. */
export interface UploadCounts {
  readonly total: number;
  readonly uploaded: number;
  /** Those the vault had already. */
  readonly had: number;
  /** Those that were in the trash, and are out of it. */
  readonly restored: number;
  /** Those the person stopped before they were through; null when nothing was stopped. */
  readonly stopped: number | null;
  /** Those that were not uploaded. */
  readonly failed: number;
  /** Those of a kind that Lar does not take, which are not among the `total`. */
  readonly leftOut: { readonly count: number };
  /** The share that is through, from 0 to 1. */
  readonly share: number;
  /** Whether some are looked for, waiting, or being sent. */
  readonly going: boolean;
  /** Whether more are still looked for. */
  readonly looking: boolean;
  /** Whether the server is out of reach. They go on once it is back. */
  readonly away: boolean;
}

/** Why a file was not uploaded, as a person reads it. */
export const NOT_UPLOADED = {
  empty: "This file is empty.",
  gone: "This file changed or is gone. Pick it again.",
  unopened: "This can't be opened.",
  kind: "Lar doesn't take files of this kind.",
  signIn: "The server doesn't take your sign-in. Try again, or sign in again.",
  forbidden: "You may not upload photos.",
  broken: "This file didn't arrive whole.",
} as const;

/** The server ends most of its messages without a full stop. */
export const asSentence = (words: string): string => (/[.!?]$/u.test(words) ? words : `${words}.`);

const said = (count: number, words: string): ReadonlyArray<string> =>
  count === 0 ? [] : [`${count.toLocaleString()} ${words}`];

/** What became of the files that went, as short as it can be said. */
export const outcomeOf = ({
  uploaded,
  had,
  restored,
  stopped,
  failed,
}: Pick<UploadCounts, "failed" | "had" | "restored" | "stopped" | "uploaded">): string => {
  const outcomes = [
    ...said(uploaded, uploaded === 1 ? "file uploaded" : "files uploaded"),
    ...said(had, "already here"),
    ...said(restored, "back from the trash"),
    ...(stopped === 0 ? ["Stopped"] : said(stopped ?? 0, "stopped")),
  ];

  return outcomes.length + failed === 0 ? "Nothing to upload" : outcomes.join(" · ");
};

/** How many files were not uploaded; empty when none were. */
export const notUploadedOf = ({ failed, leftOut }: Pick<UploadCounts, "failed" | "leftOut">) =>
  [...said(failed, "failed"), ...said(leftOut.count, "left out")].join(" · ");

/** The files that the uploads are about: all but those the person stopped. */
const wantedOf = ({ total, stopped }: UploadCounts): number => total - (stopped ?? 0);

/** What takes the place of a count while there is nothing to count; null when there is. */
const waitOf = (counts: UploadCounts): string | null => {
  if (counts.away) return "Reconnecting";

  return counts.looking && wantedOf(counts) === 0 ? "Looking for photos" : null;
};

/** How far it is while files go. */
export const stateOf = (counts: UploadCounts): string => {
  const { uploaded, had, restored } = counts;

  return (
    waitOf(counts) ??
    `${(uploaded + had + restored).toLocaleString()} of ${wantedOf(counts).toLocaleString()}`
  );
};

/** What a screen reader says of its own accord: that files go or wait for something, and the end. */
export const announcementOf = (counts: UploadCounts): string =>
  counts.going
    ? (waitOf(counts) ?? "Uploading")
    : [outcomeOf(counts), notUploadedOf(counts)].filter((each) => each !== "").join(", ");

/** The share that is through, as a ring shows it; null while there is none to show. */
export const measureOf = ({ share }: Pick<UploadCounts, "share">): number | null =>
  share === 0 ? null : share;
