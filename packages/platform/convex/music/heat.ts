/**
 * How much a person listens to something now, from the plays they made of it, kept as one number
 * per listening stats row (`listening.ts`) that rows can be compared and sorted by without being
 * recomputed. Each play counts 1 when it is made and half as much for every `HALF_LIFE_MS` since,
 * so a row's heat is roughly its number of plays, each halved every 30 days. A row keeps its rank,
 * `log2(Σ 2^playRank(playedAt))` over its plays: ranks order rows by their heat at any moment, a
 * new play adds to a rank whatever order plays arrive in, and a rank stays a small number for
 * centuries either side of the epoch, where the sum itself would pass a double's range.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long it takes a play to count half as much toward a row's heat. */
export const HALF_LIFE_MS = 30 * DAY_MS;

/**
 * The fixed moment ranks are measured from, 2026-01-01 UTC. Every stored rank depends on it, so it
 * never changes.
 */
export const RANK_EPOCH_MS = Date.UTC(2026, 0, 1);

/** The rank of one play made at `playedAt`: the half-lives from the epoch to it. */
export const playRank = (playedAt: number): number => (playedAt - RANK_EPOCH_MS) / HALF_LIFE_MS;

/**
 * The rank of two sets of plays together, `log2(2^left + 2^right)`, computed from the larger so
 * neither power is ever taken alone. It is commutative, and associative up to a double's rounding.
 */
export const addRanks = (left: number, right: number): number => {
  const high = Math.max(left, right);
  const low = Math.min(left, right);

  return high + Math.log1p(2 ** (low - high)) / Math.LN2;
};

/** The rank of plays made at `times`, which must name at least one. */
export const rankOf = (times: readonly [number, ...ReadonlyArray<number>]): number => {
  const [first, ...rest] = times;

  return rest.reduce((rank, playedAt) => addRanks(rank, playRank(playedAt)), playRank(first));
};

/** A rank's heat at `now`: about its plays, each halved for every 30 days since it was made. */
export const heatAt = (rank: number, now: number): number => 2 ** (rank - playRank(now));

/** The rank whose heat at `now` is `heat`, the lowest rank a row needs to be that hot now. */
export const rankAtHeat = (heat: number, now: number): number => playRank(now) + Math.log2(heat);
