/**
 * How any change to photos is made: in the person's order, as many photos at a time as the server
 * takes, told in words, and taken back by what the server says it did.
 */
import { isFailure } from "./failure";
import type { DescribeFailure, FailureTag } from "./failure";
import { PhotoId } from "./photo-id";
import type { Tile } from "./tile";
import type { TakeBack } from "./undo";

/** A photo a change moved, and the shelf it left it on; null for a change of no shelf. */
export interface Changed {
  readonly id: PhotoId;
  readonly shelf: "archive" | "timeline" | "trash" | null;
}

/** Tells a person how a change went, and what they can do about it. */
export interface Tell {
  /**
   * Hears that a change to some photos is made, which Undo belongs to from now on. `onTaken` hears
   * that the person takes it back, and when that is over.
   */
  readonly start: (
    ids: ReadonlyArray<PhotoId>,
    onTaken: (over: Promise<void>) => void,
  ) => {
    /**
     * To wait for before the change goes to the server, after what was taken back before it and all
     * that was asked of its photos.
     */
    readonly turn: Promise<void>;
    /**
     * Says how it went: in words, or null for one that shows by itself, and with what takes it back,
     * null when it did nothing. Call it once, however the change goes.
     *
     * @param offered - Whether the words come with a button for that. Without one Undo is still for
     *   this change, whose `takeBack` then says why it can't be.
     */
    readonly say: (words: string | null, takeBack: TakeBack | null, offered?: boolean) => void;
    /** Goes on taking it back, after all that was asked of its photos by then. */
    readonly again: (takeBack: TakeBack) => Promise<void>;
  };
  /** Says what was not done, and offers to try again where that can help. */
  readonly trouble: (words: string, again?: () => void) => void;
  /** The client's line for any failure of a command. */
  readonly describe: DescribeFailure;
}

/** The most photos one command changes. */
const MOST_AT_ONCE = 200;

/** What one command did to the photos it was for. */
type Answer =
  /** The photos that were not as asked already. */
  | { readonly changed: ReadonlyArray<Changed> }
  /** What the photos would go to is closed to the person, in words, whichever photo is tried. */
  | { readonly closed: string };

/** Runs one command on some photos. */
export type Run = (photoIds: Array<PhotoId>) => Promise<Answer>;

/** The answer of a command that changed the shelf of no photo. */
export const inPlace = (ids: ReadonlyArray<PhotoId>): Answer => ({
  changed: ids.map((id) => ({ id, shelf: null })),
});

/** A change to some photos, in words, and the change that takes it back. */
export interface Change {
  readonly run: Run;
  readonly done: string;
  /** Said when every photo was as asked already. */
  readonly already: string;
  /** Takes back the photos the change left on `shelf`, but none that is elsewhere by now. */
  readonly undo: (shelf: Changed["shelf"]) => Run;
  /** The photos the person can't take back, and what Undo says when there are some of them. */
  readonly final?: {
    readonly ids: ReadonlySet<PhotoId>;
    readonly why: (count: number) => string;
  };
  /** Hears which photos it is asked of, or Undo for them when `back`, and when that is over. */
  readonly onAsk?: (ids: ReadonlyArray<PhotoId>, back: boolean, over: Promise<void>) => void;
}

/** What became of the photos a change was for. The ones it does not count were as asked already. */
interface Outcome {
  readonly changed: ReadonlyArray<Changed>;
  /** Why the server will not change a photo as it is now, once for each such photo. */
  readonly refusals: ReadonlyArray<unknown>;
  /** The ones the change did not get to, and what stopped it. */
  readonly left: ReadonlyArray<PhotoId>;
  readonly cause: unknown;
  /** Why none of those can be changed any more, in words; null when another try may do it. */
  readonly closed: string | null;
}

const NOTHING: Outcome = {
  changed: [],
  refusals: [],
  left: [],
  cause: null,
  closed: null,
};

const together = (one: Outcome, other: Outcome): Outcome => ({
  changed: [...one.changed, ...other.changed],
  refusals: [...one.refusals, ...other.refusals],
  left: [...one.left, ...other.left],
  cause: one.cause ?? other.cause,
  closed: one.closed ?? other.closed,
});

/** The failures that say no to a photo as it is, however often they are asked. */
const REFUSALS: ReadonlyArray<FailureTag> = ["Conflict", "Forbidden", "InvalidArgs", "NotFound"];

/** Whether a failure says no to what was asked, and not that it could not be asked. */
export const isRefusal = (cause: unknown): boolean => REFUSALS.some((tag) => isFailure(cause, tag));

/**
 * Runs `run` on `ids`, as many at a time as a command takes. One photo the server refuses fails its
 * whole command, so that one is run again as two halves until the refused photos are by themselves.
 * Any other failure ends the change there.
 */
const runOn = async (ids: ReadonlyArray<PhotoId>, run: Run): Promise<Outcome> => {
  if (ids.length === 0) return NOTHING;

  if (ids.length > MOST_AT_ONCE) return inTwo(ids, MOST_AT_ONCE, run);

  try {
    const answer = await run([...ids]);

    return "closed" in answer
      ? { ...NOTHING, left: ids, closed: answer.closed }
      : { ...NOTHING, ...answer };
  } catch (cause) {
    if (!isRefusal(cause)) return { ...NOTHING, left: ids, cause };

    return ids.length === 1
      ? { ...NOTHING, refusals: [cause] }
      : inTwo(ids, Math.ceil(ids.length / 2), run);
  }
};

/** Runs `run` on the first `count` of `ids`, and then on the rest unless something stopped it. */
const inTwo = async (ids: ReadonlyArray<PhotoId>, count: number, run: Run): Promise<Outcome> => {
  const first = await runOn(ids.slice(0, count), run);

  return first.left.length > 0
    ? { ...first, left: [...first.left, ...ids.slice(count)] }
    : together(first, await runOn(ids.slice(count), run));
};

const inWords = (count: number, done: string): string =>
  `${count === 1 ? "Photo" : `${count.toLocaleString()} photos`} ${done}`;

const keptInWords = (count: number): string =>
  count === 1
    ? "1 photo changed since, so it stays as it is"
    : `${count.toLocaleString()} photos changed since, so they stay as they are`;

const goneInWords = (count: number): string =>
  count === 1 ? "1 photo is gone" : `${count.toLocaleString()} photos are gone`;

const refusedInWords = (count: number, why: string): string =>
  `${count === 1 ? "1 photo stays" : `${count.toLocaleString()} photos stay`} as before. ${why}`;

/** The photos of a selection a change is for, and what to say of the others. */
export interface Taken {
  readonly ids: ReadonlyArray<PhotoId>;
  readonly also: string;
}

/** The ids of tiles as the server's commands take them. */
export const idsOf = (tiles: ReadonlyArray<Tile>): ReadonlyArray<PhotoId> =>
  tiles.map(({ id }) => PhotoId.make(id));

/** Those the server has read, which alone can be favorites or in an album. */
export const readyOf = (tiles: ReadonlyArray<Tile>): Taken => {
  const ready = tiles.filter(({ state }) => state === "ready");
  const others = tiles.length - ready.length;

  return { ids: idsOf(ready), also: others === 0 ? "" : `, ${others.toLocaleString()} not ready` };
};

/** Makes a change to some photos; with `quiet`, it says nothing when it went well. */
export type Make = (taken: Taken, change: Change, quiet?: boolean) => Promise<void>;

/**
 * Makes changes, which `tell` tells of. Taking one back undoes what it really did, by the server's
 * answer, and only where the photo is still as the change left it, which the server checks as it
 * does so.
 */
export const maker = (tell: Tell): Make => {
  /** Says what stopped a change before all its photos, and offers to go on where that can help. */
  const stopped = ({ left, cause, closed }: Outcome, goOn: () => void): void => {
    if (left.length === 0) return;

    if (closed === null) tell.trouble(tell.describe(cause), goOn);
    else tell.trouble(closed);
  };

  const takeBack = async (
    changed: ReadonlyArray<Changed>,
    change: Change,
    again: ReturnType<Tell["start"]>["again"],
  ): Promise<void> => {
    const outcomes = await Promise.all(
      [...Map.groupBy(changed, ({ shelf }) => shelf)].map(async ([shelf, photos]) =>
        runOn(
          photos.map(({ id }) => id),
          change.undo(shelf),
        ),
      ),
    );

    const outcome = outcomes.reduce(together, NOTHING);
    const { changed: back, refusals, left } = outcome;
    const gone = refusals.filter((refusal) => isFailure(refusal, "NotFound")).length;
    const kept = changed.length - back.length - left.length - gone;

    if (kept > 0) tell.trouble(keptInWords(kept));

    // Deleted for good, as from an emptied trash, or not this person's to see any more.
    if (gone > 0) tell.trouble(goneInWords(gone));

    stopped(outcome, () => {
      const rest = changed.filter(({ id }) => left.includes(id));

      void again(() => takeBack(rest, change, again));
    });
  };

  const make: Make = async ({ ids, also }, change, quiet = false) => {
    const { onAsk, final } = change;
    const answered = Promise.withResolvers<void>();
    /** The photos Undo turns back: all of them, until the server says which it changed. */
    let turned = ids;

    const { turn, say, again } = tell.start(ids, (over) => onAsk?.(turned, true, over));

    onAsk?.(ids, false, answered.promise);

    await turn;

    const outcome = await runOn(ids, change.run);
    const { changed, refusals, left } = outcome;

    turned = changed.map(({ id }) => id);
    answered.resolve();

    const same = ids.length - changed.length - refusals.length - left.length;
    const back = changed.filter(({ id }) => final?.ids.has(id) !== true);

    if (changed.length === 0) {
      say(quiet || same === 0 ? null : `${inWords(same, change.already)}${also}`, null);
    } else {
      say(
        quiet ? null : `${inWords(changed.length, change.done)}${also}`,
        async () => {
          await takeBack(back, change, again);

          if (final !== undefined && back.length < changed.length) {
            tell.trouble(final.why(changed.length - back.length));
          }
        },
        back.length > 0,
      );
    }

    if (refusals.length > 0) {
      tell.trouble(refusedInWords(refusals.length, tell.describe(refusals[0])));
    }

    stopped(outcome, () => void make({ ids: left, also: "" }, change, quiet));
  };

  return make;
};
