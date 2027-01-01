/** How often a film was loaded anew since it became another file on the server while it played. */
export interface Reloads {
  /** Names the film. */
  readonly key: string;
  /** How often it changed since the person last asked for it. */
  readonly changes: number;
  /** Goes up each time it is to be loaded anew. */
  readonly round: number;
}

/** How often a changed film is loaded anew by itself. One that goes on changing is no film to play. */
const MOST = 1;

export const NO_RELOAD: Reloads = { key: "", changes: 0, round: 0 };

const changesOf = ({ key, changes }: Reloads, film: string): number => (key === film ? changes : 0);

/** Whether the film changed once too often, so it is loaded no more until the person asks. */
export const isUnsteady = (reloads: Reloads, film: string): boolean =>
  changesOf(reloads, film) > MOST;

/** After the film became another file. */
export const afterChange = (reloads: Reloads, film: string): Reloads => {
  const changes = changesOf(reloads, film) + 1;

  return { key: film, changes, round: reloads.round + (changes > MOST ? 0 : 1) };
};

/** After the person asked for it again. */
export const askedAgain = (reloads: Reloads, film: string): Reloads =>
  isUnsteady(reloads, film) ? { key: film, changes: 0, round: reloads.round + 1 } : reloads;
