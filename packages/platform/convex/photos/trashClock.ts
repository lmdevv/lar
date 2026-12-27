import type { WithoutSystemFields } from "convex/server";

import type { Doc } from "../_generated/dataModel";

/**
 * When the photos in the trash go. The 30 days are counted on a clock of the trash's own, which runs
 * only while the server does: it notes every hour that it is up, and a note that comes too long
 * after the one before it, or before it, adds nothing. So days that the server was off do not count,
 * and a clock that is wrong for a while, or is set back or ahead, deletes nothing early. What the
 * notes cannot see is an outage, or a change of the clock, of up to `GAP_MAX_MS`: that much counts
 * as time the server was up.
 *
 * Every time stored of a trash is of that clock: `trashedAt`, `lastTrashedAt`, `emptiedAt`, and
 * `trashFrom`. Only what a client is told, `goesAt`, is of the server's.
 */

const MINUTE_MS = 60 * 1000;

const HOUR_MS = 60 * MINUTE_MS;

const DAY_MS = 24 * HOUR_MS;

/** How long a photo is in the trash before the daily purge deletes it. */
export const TRASH_MS = 30 * DAY_MS;

/**
 * The most that may be between two notes for the time to count: half an hour more than there is. An
 * outage shorter than this looks like time the server was up, and so does the clock being set by
 * less, so each can shorten the 30 days by no more.
 */
export const GAP_MAX_MS = 1.5 * HOUR_MS;

/** How long after a note the next one is due. */
export const NOTE_MS = HOUR_MS;

/**
 * How long a run waits from the note that begins it to its first batch. A restore needs seconds from
 * the end of its import to the step that ends every run, and a note can come between the two.
 */
export const RUN_WAIT_MS = 5 * MINUTE_MS;

/** What the trash's clock stands at, as `photoTrash` holds it beside the note that is to come. */
export type TrashState = Omit<WithoutSystemFields<Doc<"photoTrash">>, "note">;

/** The clock of a trash that had none: it starts now, and nothing before counts. */
export const startedAt = (now: number): TrashState => ({
  notedAt: now,
  lived: now,
  from: now,
  run: null,
  wanted: false,
});

/** Whether the time since the last note can be true. */
const isCounting = ({ notedAt }: TrashState, now: number): boolean =>
  now >= notedAt && now - notedAt <= GAP_MAX_MS;

/** The trash's time when the server's clock says `now`. */
export const livedBy = (state: TrashState, now: number): number =>
  isCounting(state, now) ? state.lived + (now - state.notedAt) : state.lived;

/**
 * The clock for something that happens `now` and is to be counted from. Where the time since the
 * last note is not known the clock goes on from now, so that `livedBy` is right from here on,
 * whatever the server's clock is set to next. The server was off, or an old copy of its disk was
 * put back, so a run that was under way ends.
 */
export const caughtUp = (state: TrashState, now: number): TrashState =>
  isCounting(state, now) ? state : { ...state, notedAt: now, run: null };

/**
 * The clock after a backup was restored. The trash is as it was then, with photos that were rescued
 * since. So the clock goes on from a day after every time the backup has: each photo in the trash
 * starts its time anew, what was emptied before counts for nothing, and a purge that was under way
 * stops. It goes on from a day after now if that is later, which is mostly ahead of the clock this
 * server had before the restore. Earlier restores put that clock ahead too, and the server's own can
 * be set back, so it can also have been as late or later.
 */
export const restoredAt = (state: TrashState, now: number): TrashState => {
  const from = Math.max(state.lived, now) + DAY_MS;

  return { notedAt: now, lived: from, from, run: null, wanted: false };
};

/**
 * The clock to go on from, of a trash that has `state`, or null before it has one. `isLatest` says
 * whether the hourly note that the database names as the next is still to come. Convex keeps its
 * scheduled calls through an import, which replaces the tables alone, so an older database that was
 * put back names a note that came long ago. Nothing may have told the trash so, and its time starts
 * anew (`restoredAt`). So it does when a note failed, as nothing would tell of an older database,
 * and after a restore, which cancels the note.
 */
export const continued = (state: TrashState | null, isLatest: boolean, now: number): TrashState => {
  if (state === null) return startedAt(now);

  return isLatest ? state : restoredAt(state, now);
};

/**
 * The clock after an hourly note that was scheduled when it said `lived`. If it says less now, a
 * restore began this note and an older database was put back after it, so its time starts anew.
 *
 * If a run was asked for, it begins and is named `run`. It stays asked for until its first batches
 * are started (`startedRun`), as the server may go off. A run begins only at a note that counts and
 * came its hour after the last. So one that comes as the server starts from a copy of its disk
 * begins none, unless the last note in the copy is no older than `GAP_MAX_MS`.
 */
export const noted = (
  state: TrashState,
  { lived, now, run }: { readonly lived: number; readonly now: number; readonly run: string },
): TrashState => {
  if (state.lived < lived) return restoredAt({ ...state, lived }, now);

  const next = { ...caughtUp(state, now), notedAt: now, lived: livedBy(state, now) };

  const begins = state.wanted && isCounting(state, now) && now - state.notedAt >= NOTE_MS;

  return begins ? { ...next, run } : next;
};

/** The clock once the day's run is asked for, which a later note begins (`noted`). */
export const askedRun = (state: TrashState): TrashState =>
  state.wanted ? state : { ...state, wanted: true };

/** The clock once the batches of the run that was asked for are started. */
export const startedRun = (state: TrashState): TrashState =>
  state.wanted ? { ...state, wanted: false } : state;

/**
 * Whether a batch may go on in the latest database: always for its owner, with `run` null, and for
 * the daily run only while it is the latest one and the server is known to have been up.
 */
export const goesOn = (state: TrashState, run: string | null, now: number): boolean =>
  run === null || (state.run === run && isCounting(state, now));

/**
 * When a photo put in a vault's trash `now`, by the trash's clock, says it was: after `last`, the
 * latest time that any photo of the vault ever had there, and after the clock last started. So a
 * time tells what was there first, though the clock can be behind, as after an outage.
 */
export const trashTime = ({ from }: Pick<TrashState, "from">, last: number, now: number): number =>
  Math.max(now, last + 1, from + 1);

/**
 * What decides when the photos in one vault's trash go. What a client is told and what the purge
 * deletes both come from here, so they cannot disagree.
 */
export interface TrashClock extends Pick<TrashState, "notedAt" | "lived"> {
  /** What was put there by then is to be deleted now, as the owner asked; null when they did not. */
  readonly emptiedAt: number | null;
  /** Time in the trash before this does not count. */
  readonly from: number;
}

/** The clock of a vault's trash. */
export const trashClockOf = (
  { notedAt, lived, from }: TrashState,
  { emptiedAt, trashFrom }: Pick<Doc<"photoVaults">, "emptiedAt" | "trashFrom">,
): TrashClock => ({
  notedAt,
  lived,
  emptiedAt: emptiedAt !== undefined && emptiedAt >= from ? emptiedAt : null,
  from: Math.max(from, trashFrom ?? 0),
});

/**
 * The earliest that a photo put into the trash at `trashedAt` is deleted for good, by the server's
 * clock: it holds if the server stays on, and moves back by the time it does not.
 */
export const goesAt = (
  { emptiedAt, from, notedAt, lived }: TrashClock,
  trashedAt: number,
): number =>
  emptiedAt !== null && trashedAt <= emptiedAt
    ? notedAt
    : notedAt + (Math.max(trashedAt, from) + TRASH_MS - lived);

/**
 * The latest `trashedAt` whose time in the trash is over once the trash's clock says `lived`, or
 * null when none can be: those for which `goesAt` is past, but for what the owner emptied.
 */
export const agedBy = ({ from }: Pick<TrashClock, "from">, lived: number): number | null =>
  lived - from >= TRASH_MS ? lived - TRASH_MS : null;
