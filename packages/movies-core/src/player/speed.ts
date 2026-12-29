/** The playback speeds offered in the player, in menu order. */
export const SPEEDS: ReadonlyArray<number> = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** `1×`, `1.25×`. */
export const speedLabel = (rate: number): string => `${String(rate)}×`;
