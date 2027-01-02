import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { ItemGate, Reach } from "../core/permissions/grants";
import { ratingHides } from "../core/permissions/policy";
import { readsOf } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import { explicitTotalsOf } from "./totals";
import type { Totals, TrackTotals } from "./totals";

/** The two explicit counters, each of at most 16 shards. */
const EXPLICIT_READS = readsOf(2, 32);

const ZERO: TrackTotals = { tracks: 0, durationMs: 0 };

const without = (all: TrackTotals, explicit: TrackTotals): TrackTotals => ({
  tracks: all.tracks - explicit.tracks,
  durationMs: all.durationMs - explicit.durationMs,
});

/** Totals for the songs this gate can show. */
export const visibleLibraryTotals = async (
  db: DatabaseReader,
  budget: ReadBudget,
  gate: ItemGate,
  all: Totals,
): Promise<Totals> => {
  if (gate.admits({ domain: "music", explicit: true })) return all;

  if (!budget.take(EXPLICIT_READS)) return { ...all, ...ZERO };

  return { ...all, ...without(all, await explicitTotalsOf(db, gate.library._id)) };
};

interface VisibleCounts {
  readonly album: (album: Doc<"albums">) => TrackTotals;
  readonly artist: (artist: Doc<"artists">) => number;
}

/** Visible song totals for cards and details that have already passed the library access check. */
export const visibleCounts = (reach: Reach): VisibleCounts => {
  const { principal } = reach.lent?.maker ?? reach;

  const filtered =
    principal.kind === "person" &&
    principal.restrictions !== null &&
    ratingHides(principal.restrictions, { domain: "music", explicit: true });

  return {
    album: (album) => {
      const all = { tracks: album.trackCount, durationMs: album.durationMs };

      return filtered ? without(all, album.explicitTotals ?? ZERO) : all;
    },
    artist: (artist) => {
      const all = artist.trackCount ?? 0;

      return !filtered || all === 0 ? all : all - (artist.explicitTrackCount ?? 0);
    },
  };
};
