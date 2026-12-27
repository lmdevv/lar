import type { Named, Progress } from "./uploads";

const said = (count: number, words: string): ReadonlyArray<string> =>
  count === 0 ? [] : [`${count.toLocaleString()} ${words}`];

/** What became of the files that went, as short as it can be said. */
export const outcomeOf = ({ uploaded, had, restored, stopped, failed }: Progress): string => {
  const outcomes = [
    ...said(uploaded, uploaded === 1 ? "file uploaded" : "files uploaded"),
    ...said(had, "already here"),
    ...said(restored, "back from the trash"),
    ...(stopped === 0 ? ["Stopped"] : said(stopped ?? 0, "stopped")),
  ];

  return outcomes.length + failed === 0 ? "Nothing to upload" : outcomes.join(" · ");
};

/** How many files were not uploaded; empty when none were. */
export const notUploadedOf = ({ failed, leftOut }: Progress): string =>
  [...said(failed, "failed"), ...said(leftOut.count, "left out")].join(" · ");

/** The files that the uploads are about: all but those the person stopped. */
const wantedOf = ({ total, stopped }: Progress): number => total - (stopped ?? 0);

/** What takes the place of a count while there is nothing to count; null when there is. */
const waitOf = (progress: Progress): string | null => {
  if (progress.away) return "Reconnecting";

  return progress.looking && wantedOf(progress) === 0 ? "Looking for photos" : null;
};

/** How far it is while files go. */
export const stateOf = (progress: Progress): string => {
  const { uploaded, had, restored } = progress;

  return (
    waitOf(progress) ??
    `${(uploaded + had + restored).toLocaleString()} of ${wantedOf(progress).toLocaleString()}`
  );
};

/** What a screen reader says of its own accord: that files go or wait for something, and the end. */
export const announcementOf = (progress: Progress): string =>
  progress.going
    ? (waitOf(progress) ?? "Uploading")
    : [outcomeOf(progress), notUploadedOf(progress)].filter((each) => each !== "").join(", ");

/** The share that is through, as a ring shows it; null while there is none to show. */
export const measureOf = ({ share }: Progress): number | null => (share === 0 ? null : share);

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
export const reasonsOf = ({ failures, leftOut }: Progress): ReadonlyArray<Reason> => [
  ...failures.map((failure) => reasonOf(failure.why, failure)),
  ...(leftOut.count === 0 ? [] : [reasonOf("Lar doesn't take files of this kind.", leftOut)]),
];
