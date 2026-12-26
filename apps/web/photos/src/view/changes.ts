import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";
import type { FailureTag } from "@lar-media/ui/lib/failure";
import { useMemo } from "react";

import { PhotoId } from "@/library/photo-id";
import type { Tile } from "@/timeline/tile";

import { toasts } from "./toasts";
import type { TakeBack } from "./undo";

/** The server's commands that change photos, each all of the photos it is given or none. */
type Commands = Pick<PlatformSdk["photos"]["assets"], "archive" | "favorite" | "restore" | "trash">;

/** A photo a change moved, and the shelf it left it on; null for a change of no shelf. */
interface Changed {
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
     */
    readonly say: (words: string | null, takeBack: TakeBack | null) => void;
    /** Goes on taking it back, after all that was asked of its photos by then. */
    readonly again: (takeBack: TakeBack) => Promise<void>;
  };
  /** Says what was not done, and offers to try again where that can help. */
  readonly trouble: (words: string, again?: () => void) => void;
}

/** The most photos one command changes. */
const MOST_AT_ONCE = 200;

/** Changes photos, and answers the ones that were not as asked already. */
type Run = (photoIds: Array<PhotoId>) => Promise<ReadonlyArray<Changed>>;

/** A change to some photos, in words, and the change that takes it back. */
interface Change {
  readonly run: Run;
  readonly done: string;
  /** Said when every photo was as asked already. */
  readonly already: string;
  /** Takes back the photos the change left on `shelf`, but none that is elsewhere by now. */
  readonly undo: (shelf: Changed["shelf"]) => Run;
  /** What it asks of the photos' hearts, for one that turns them. */
  readonly favorite?: boolean;
}

/** What became of the photos a change was for. The ones it does not name were as asked already. */
interface Outcome {
  readonly changed: ReadonlyArray<Changed>;
  /** Why the server will not change a photo as it is now, once for each such photo. */
  readonly refusals: ReadonlyArray<unknown>;
  /** The ones the change did not get to, and what stopped it. */
  readonly left: ReadonlyArray<PhotoId>;
  readonly cause: unknown;
}

const NOTHING: Outcome = { changed: [], refusals: [], left: [], cause: null };

const together = (one: Outcome, other: Outcome): Outcome => ({
  changed: [...one.changed, ...other.changed],
  refusals: [...one.refusals, ...other.refusals],
  left: [...one.left, ...other.left],
  cause: one.cause ?? other.cause,
});

/** The failures that say no to a photo as it is, however often they are asked. */
const REFUSALS: ReadonlyArray<FailureTag> = ["Conflict", "Forbidden", "InvalidArgs", "NotFound"];

/**
 * Runs `run` on `ids`, as many at a time as a command takes. One photo the server refuses fails its
 * whole command, so that one is run again as two halves until the refused photos are by themselves.
 * Any other failure ends the change there.
 */
const runOn = async (ids: ReadonlyArray<PhotoId>, run: Run): Promise<Outcome> => {
  if (ids.length === 0) return NOTHING;

  if (ids.length > MOST_AT_ONCE) return inTwo(ids, MOST_AT_ONCE, run);

  try {
    return { ...NOTHING, changed: await run([...ids]) };
  } catch (cause) {
    if (!REFUSALS.some((tag) => isFailure(cause, tag))) return { ...NOTHING, left: ids, cause };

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

/** What was last asked of each photo's heart, by a press or by Undo, until the server has answered. */
const hearts = new Map<PhotoId, { readonly favorite: boolean }>();

/** Keeps what is asked of some photos' hearts until `over`, unless they are asked for more by then. */
const askHearts = async (
  ids: ReadonlyArray<PhotoId>,
  favorite: boolean,
  over: Promise<void>,
): Promise<void> => {
  const asked = { favorite };

  for (const id of ids) hearts.set(id, asked);

  try {
    await over;
  } finally {
    for (const id of ids) if (hearts.get(id) === asked) hearts.delete(id);
  }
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

/** What a person does to photos. Each says how it went, and can be taken back. */
export interface PhotoChanges {
  /** Changes the photos among `tiles` that are ready, and says how many are not. */
  readonly favorite: (tiles: ReadonlyArray<Tile>, favorite: boolean) => Promise<void>;
  /** Turns one photo's heart from what was last asked of it, and says nothing when it went well. */
  readonly turnFavorite: (tile: Tile) => Promise<void>;
  /** Moves the photos of the person's vault among `tiles`, and says that the others stay. */
  readonly archive: (tiles: ReadonlyArray<Tile>, archived: boolean) => Promise<void>;
  readonly trash: (tiles: ReadonlyArray<Tile>) => Promise<void>;
  readonly restore: (tiles: ReadonlyArray<Tile>) => Promise<void>;
}

const idsOf = (tiles: ReadonlyArray<Tile>): ReadonlyArray<PhotoId> =>
  tiles.map(({ id }) => PhotoId.make(id));

/** The photos of `tiles` a change is for, and what to say of the others. */
interface Taken {
  readonly ids: ReadonlyArray<PhotoId>;
  readonly also: string;
}

/** Those of the person's vault: the photos of a library stay as its folder has them. */
const ofVault = (tiles: ReadonlyArray<Tile>): Taken => {
  const own = tiles.filter(({ inVault }) => inVault);
  const others = tiles.length - own.length;
  const stay = others === 1 ? "library photo stays" : "library photos stay";

  return { ids: idsOf(own), also: others === 0 ? "" : `, ${others.toLocaleString()} ${stay}` };
};

/** Those the server has read, which alone can be favorites. */
const readyOf = (tiles: ReadonlyArray<Tile>): Taken => {
  const ready = tiles.filter(({ state }) => state === "ready");
  const others = tiles.length - ready.length;

  return { ids: idsOf(ready), also: others === 0 ? "" : `, ${others.toLocaleString()} not ready` };
};

/**
 * The changes `commands` make to photos, which `tell` tells of. Taking one back undoes what it really
 * did, by the server's answer, and only where the photo is still as the change left it, which the
 * server checks as it does so.
 */
export const changesOf = (commands: Commands, tell: Tell): PhotoChanges => {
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

    const { changed: back, refusals, left, cause } = outcomes.reduce(together, NOTHING);
    const gone = refusals.filter((refusal) => isFailure(refusal, "NotFound")).length;
    const kept = changed.length - back.length - left.length - gone;

    if (kept > 0) tell.trouble(keptInWords(kept));

    // Deleted for good, as from an emptied trash, or not this person's to see any more.
    if (gone > 0) tell.trouble(goneInWords(gone));

    if (left.length > 0) {
      const rest = changed.filter(({ id }) => left.includes(id));

      tell.trouble(describeFailure(cause), () => void again(() => takeBack(rest, change, again)));
    }
  };

  /** Makes a change; with `quiet`, it says nothing when it went well. */
  const make = async ({ ids, also }: Taken, change: Change, quiet = false): Promise<void> => {
    const { favorite } = change;
    const answered = Promise.withResolvers<void>();
    /** The photos Undo turns back: all of them, until the server says which it changed. */
    let turned = ids;

    const { turn, say, again } = tell.start(ids, (over) => {
      if (favorite !== undefined) void askHearts(turned, !favorite, over);
    });

    if (favorite !== undefined) void askHearts(ids, favorite, answered.promise);

    await turn;

    const { changed, refusals, left, cause } = await runOn(ids, change.run);

    turned = changed.map(({ id }) => id);
    answered.resolve();

    const same = ids.length - changed.length - refusals.length - left.length;

    if (changed.length > 0) {
      say(quiet ? null : `${inWords(changed.length, change.done)}${also}`, () =>
        takeBack(changed, change, again),
      );
    } else say(quiet || same === 0 ? null : `${inWords(same, change.already)}${also}`, null);

    if (refusals.length > 0) {
      tell.trouble(refusedInWords(refusals.length, describeFailure(refusals[0])));
    }

    if (left.length > 0) {
      tell.trouble(describeFailure(cause), () => void make({ ids: left, also: "" }, change, quiet));
    }
  };

  const keep =
    (archived: boolean): Run =>
    (photoIds) =>
      commands.archive({ photoIds, archived });

  const like =
    (favorite: boolean): Run =>
    async (photoIds) => {
      const changed = await commands.favorite({ photoIds, favorite });

      return changed.map((id) => ({ id, shelf: null }));
    };

  const trash: Run = (photoIds) => commands.trash({ photoIds });
  const restore: Run = (photoIds) => commands.restore({ photoIds });

  /** Back into the trash, from the shelf a photo was restored to. */
  const trashFrom =
    (shelf: Changed["shelf"]): Run =>
    (photoIds) =>
      commands.trash({ photoIds, from: shelf === "archive" ? "archive" : "timeline" });

  const liking = (favorite: boolean): Change => ({
    run: like(favorite),
    done: favorite ? "added to favorites" : "removed from favorites",
    already: favorite ? "already in favorites" : "not in favorites any more",
    undo: () => like(!favorite),
    favorite,
  });

  return {
    turnFavorite: (tile) => {
      const { favorite } = hearts.get(PhotoId.make(tile.id)) ?? tile;

      return make(readyOf([tile]), liking(!favorite), true);
    },
    favorite: (tiles, favorite) => make(readyOf(tiles), liking(favorite)),
    archive: (tiles, archived) =>
      make(ofVault(tiles), {
        run: keep(archived),
        done: archived ? "archived" : "back in your timeline",
        already: archived ? "already archived" : "already in your timeline",
        undo: () => keep(!archived),
      }),
    trash: (tiles) =>
      make(ofVault(tiles), {
        run: trash,
        done: "moved to the trash",
        already: "already in the trash",
        undo: () => restore,
      }),
    restore: (tiles) =>
      make(ofVault(tiles), {
        run: restore,
        done: "restored",
        already: "already restored",
        undo: trashFrom,
      }),
  };
};

/** The changes a person can make to photos. */
export const usePhotoChanges = (): PhotoChanges => {
  const { photos } = usePlatform();

  return useMemo(() => changesOf(photos.assets, toasts), [photos]);
};
