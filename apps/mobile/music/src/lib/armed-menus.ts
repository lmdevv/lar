/**
 * The one row whose touch-and-hold menu is live, and its entries once its source has built them.
 * Rows hold no menu of their own: a source runs its sheet's hooks for the armed row only, so a list
 * of a few hundred rows follows no download, album, or playlist for a menu nobody opened.
 *
 * Identity rule: entries belong to the row that was armed when its source built them. `publish`
 * drops entries for a row that is no longer armed, and a row reads entries only while it is the
 * armed one, so a row never shows a menu built for another.
 *
 * @template Target - What a row's menu acts on.
 * @template Entries - What a source builds for it.
 */
export interface ArmedMenus<Target, Entries> {
  readonly subscribe: (listener: () => void) => () => void;
  /** The armed row and what its menu acts on; the same object until another arming. */
  readonly arming: () => Arming<Target> | null;
  /** The entries of `row`'s menu: null unless it is armed and its source has answered. */
  readonly entriesOf: (row: string) => Entries | null;
  /** A finger went down on `row`: its menu becomes the live one, and any other row's goes. */
  readonly arm: (row: string, target: Target) => void;
  /** `row` left the screen; its menu goes if it was the live one. */
  readonly disarm: (row: string) => void;
  /** The source built `entries` for `row`; dropped when another row was armed since. */
  readonly publish: (row: string, entries: Entries) => void;
}

/** The row a finger went down on last, and what its menu acts on. */
interface Arming<Target> {
  readonly row: string;
  readonly target: Target;
}

interface State<Target, Entries> {
  readonly arming: Arming<Target> | null;
  readonly entries: Entries | null;
}

/** A store of the armed row menu, with no row armed. */
export const createArmedMenus = <Target, Entries>(): ArmedMenus<Target, Entries> => {
  let state: State<Target, Entries> = { arming: null, entries: null };
  const listeners = new Set<() => void>();

  const set = (next: State<Target, Entries>) => {
    state = next;

    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    arming: () => state.arming,
    entriesOf: (row) => (state.arming?.row === row ? state.entries : null),
    arm: (row, target) => {
      if (state.arming?.row === row && state.arming.target === target) return;

      // The same row keeps its entries until its new source answers, so an open menu never empties.
      set({ arming: { row, target }, entries: state.arming?.row === row ? state.entries : null });
    },
    disarm: (row) => {
      if (state.arming?.row === row) set({ arming: null, entries: null });
    },
    publish: (row, entries) => {
      if (state.arming?.row === row) set({ arming: state.arming, entries });
    },
  };
};
