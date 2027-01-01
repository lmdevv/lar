/** Where the person is in a film, through every file, address, and player that plays it. */
export interface Spot {
  /** In seconds. */
  readonly position: number;
  /** Whether the person wants it to play. */
  readonly isWanted: boolean;
  /** Whether a player was just sent there, and has not been heard from elsewhere than its start. */
  readonly isSent: boolean;
}

/** A film the person just pressed Play on. */
export const START: Spot = { position: 0, isWanted: true, isSent: false };

/** How close to its start a film is that has not gone anywhere yet, in seconds. */
const AT_START = 1;

/** How close to its end a film stops, in seconds: its sound may be a little longer than its pictures. */
const AT_END = 0.1;

/** Whether a film is at its end, where a player plays nothing more. One that loads has no duration. */
export const isAtEnd = (position: number, duration: number): boolean =>
  duration > 0 && position >= duration - AT_END;

/** After a player that has the film from its start was sent to where the person is. */
export const sentTo = (spot: Spot): Spot => ({ ...spot, isSent: true });

/**
 * After the player said where it is. A film that was loaded anew says its start first, which is not
 * where the person is.
 */
export const heardAt = (spot: Spot, position: number): Spot =>
  spot.isSent && position < AT_START && spot.position >= AT_START
    ? spot
    : { ...spot, position, isSent: false };

/**
 * After the player began to play or stopped. One that has its film anew stands still at first, which
 * is not what the person wants.
 */
export const heardPlaying = (spot: Spot, isPlaying: boolean): Spot => ({
  ...spot,
  isWanted: isPlaying || (spot.isSent && spot.isWanted),
});
