import { getDocumentSize } from "convex/values";

import { LIST_CALL_READS } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { DOCUMENT_BYTES } from "./fit";

/** What reads cost against Convex's per-call limits: index ranges, documents, and bytes. */
export interface Reads {
  readonly ranges: number;
  readonly documents: number;
  readonly bytes: number;
}

/** Reads of `documents` small rows, as most of the movies reads are. */
export const readsOf = (
  ranges: number,
  documents: number,
  bytes = documents * DOCUMENT_BYTES.small,
): Reads => ({ ranges, documents, bytes });

/** Two costs paid one after the other. */
export const plus = (left: Reads, right: Reads): Reads =>
  readsOf(left.ranges + right.ranges, left.documents + right.documents, left.bytes + right.bytes);

/** `cost` paid `count` times. */
export const times = (cost: Reads, count: number): Reads =>
  readsOf(cost.ranges * count, cost.documents * count, cost.bytes * count);

/**
 * What one call's reads may cost at most. Convex fails a call past 4,096 index ranges, 32,000
 * documents, or 16 MiB read (ADR 0013), counting a range for every `get` and every query; this
 * leaves 1,096 ranges, 2,000 documents, and 4 MiB for the call's fixed work. Every read reserves
 * the most its documents can take before it reads, so the bytes left always cover the largest
 * document Convex allows (1 MiB) and more.
 */
export const CALL_READS: Reads = readsOf(3_000, 30_000, 12 * 1024 * 1024);

/** One `db.get` of a small row: a range, and at most one document. */
export const GET: Reads = readsOf(1, 1);

/** One indexed query that returns at most `documents` small rows. */
export const queryOf = (documents: number): Reads => readsOf(1, documents);

/** One `db.get` of a title. */
export const TITLE_GET: Reads = readsOf(1, 1, DOCUMENT_BYTES.titles);

/** One `db.get` of an episode. */
export const EPISODE_GET: Reads = readsOf(1, 1, DOCUMENT_BYTES.episodes);

/** Indexed queries, `ranges` of them, that return at most `count` titles in all. */
export const titlesOf = (count: number, ranges = 1): Reads =>
  readsOf(ranges, count, count * DOCUMENT_BYTES.titles);

/** Indexed queries, `ranges` of them, that return at most `count` episodes in all. */
export const episodesOf = (count: number, ranges = 1): Reads =>
  readsOf(ranges, count, count * DOCUMENT_BYTES.episodes);

/** One indexed query that returns at most `count` credits. */
export const creditRowsOf = (count: number): Reads =>
  readsOf(1, count, count * DOCUMENT_BYTES.credits);

/** One search that returns at most `count` people. */
export const peopleOf = (count: number): Reads => readsOf(1, count, count * DOCUMENT_BYTES.people);

/** One indexed query that returns at most `count` collections. */
export const collectionsOf = (count: number): Reads =>
  readsOf(1, count, count * DOCUMENT_BYTES.collections);

/**
 * What deciding one library for the principal of `reach` reads the first time: the library, and
 * one grant query per grant key (their own, the household's, and each group's), as `levelOn` does.
 */
export const libraryCheck = (reach: Reach): Reads => {
  const keys = reach.direct.length + reach.groups.length;

  return readsOf(1 + keys, 1 + keys);
};

/**
 * What every access-checked call reads before its own rows: the caller and their session, and the
 * principal's reach (their group memberships), as `decidableRows` charges them.
 */
export const callReads = (reach: Reach): Reads =>
  readsOf(LIST_CALL_READS + 1, LIST_CALL_READS + reach.groups.length);

/** A share of one call's reads, charged against the call's total as well as its own cap. */
export interface ReadBudget {
  /** Charges `cost` when it fits both this budget and every budget it is part of. */
  readonly take: (cost: Reads) => boolean;
  /**
   * Gives back what a read reserved beyond what it read, or charges what it read beyond its
   * reservation, here and in every budget this is part of.
   */
  readonly settle: (difference: Reads) => void;
  /** What is left to spend, as the tightest of this budget and the ones it is part of. */
  readonly left: () => Reads;
  /** A part of this budget: at most `share` (0 to 1) of what is left of it now. */
  readonly part: (share: number) => ReadBudget;
}

const fits = (cost: Reads, room: Reads): boolean =>
  cost.ranges <= room.ranges && cost.documents <= room.documents && cost.bytes <= room.bytes;

const budgetWith = (cap: Reads, parent: ReadBudget | null): ReadBudget => {
  let spent = readsOf(0, 0, 0);

  const left = (): Reads => {
    const mine = readsOf(
      cap.ranges - spent.ranges,
      cap.documents - spent.documents,
      cap.bytes - spent.bytes,
    );

    const above = parent?.left() ?? mine;

    return readsOf(
      Math.min(mine.ranges, above.ranges),
      Math.min(mine.documents, above.documents),
      Math.min(mine.bytes, above.bytes),
    );
  };

  const budget: ReadBudget = {
    take: (cost) => {
      if (!fits(cost, left()) || (parent !== null && !parent.take(cost))) return false;

      spent = plus(spent, cost);

      return true;
    },
    settle: (difference) => {
      spent = readsOf(
        spent.ranges - difference.ranges,
        spent.documents - difference.documents,
        spent.bytes - difference.bytes,
      );

      parent?.settle(difference);
    },
    left,
    part: (share) => {
      const room = left();

      return budgetWith(
        readsOf(
          Math.floor(room.ranges * share),
          Math.floor(room.documents * share),
          Math.floor(room.bytes * share),
        ),
        budget,
      );
    },
  };

  return budget;
};

/** A budget of `cap` alone, for the stack suite's probe of what one read of a call costs. */
export const readBudget = (cap: Reads): ReadBudget => budgetWith(cap, null);

/** One call's read budget, with what `reach`'s call reads before its rows already charged. */
export const callBudget = (reach: Reach): ReadBudget => {
  const fixed = callReads(reach);

  return budgetWith(
    readsOf(
      CALL_READS.ranges - fixed.ranges,
      CALL_READS.documents - fixed.documents,
      CALL_READS.bytes - fixed.bytes,
    ),
    null,
  );
};

type Measured = Parameters<typeof getDocumentSize>[0];

/**
 * Settles a read that reserved `reserved` on what it returned: each document at its real size, as
 * Convex measures it, and a missing one at none.
 */
export const settleRead = (
  budget: ReadBudget,
  reserved: Reads,
  read: ReadonlyArray<Measured | null>,
): void => {
  const found = read.filter((doc) => doc !== null);
  const bytes = found.reduce((sum, doc) => sum + getDocumentSize(doc), 0);

  budget.settle(readsOf(0, reserved.documents - found.length, reserved.bytes - bytes));
};

/** How many titles a single read can reserve for now, within what is left of `budget`. */
export const titlesAffordable = (budget: ReadBudget): number =>
  Math.max(0, Math.floor(budget.left().bytes / DOCUMENT_BYTES.titles));
