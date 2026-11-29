/**
 * The one row whose touch-and-hold menu is live, and its entries once its source has built them.
 * Rows hold no menu of their own: a source runs its sheet's hooks for the armed row only, so a list
 * of a few hundred rows follows no download, album, or playlist for a menu nobody opened.
 *
 * Identity rule: entries belong to the arming they were built for. Each press arms its row anew;
 * `publish` drops entries built for an earlier arming, and a row reads entries only while it is
 * the armed one, so a row never shows a menu built for another.
 *
 * Fixed items: the first entries built after a press decide the menu's items and their order. A
 * later build for the same press goes through `settle`, which keeps those items in their places
 * and only changes each in place, so an item never moves under the finger.
 *
 * @template Target - What a row's menu acts on.
 * @template Entries - What a source builds for it.
 */
export interface ArmedMenus<Target, Entries> {
  readonly subscribe: (listener: () => void) => () => void;
  /** The current arming; a new object for each press. */
  readonly arming: () => Arming<Target> | null;
  /** The entries of `row`'s menu: null unless it is armed and a source has answered. */
  readonly entriesOf: (row: string) => Entries | null;
  /** A finger went down on `row`: its menu becomes the live one, and any other row's goes. */
  readonly arm: (row: string, target: Target) => void;
  /** `row` left the screen; its menu goes if it was the live one. */
  readonly disarm: (row: string) => void;
  /** A source built `entries` for `arming`; dropped when another press armed a row since. */
  readonly publish: (arming: Arming<Target>, entries: Entries) => void;
}

/** One press on a row, and what its menu acts on. */
interface Arming<Target> {
  readonly row: string;
  readonly target: Target;
  /** Counts presses, so each press's source is a new one. */
  readonly press: number;
}

interface State<Target, Entries> {
  readonly arming: Arming<Target> | null;
  readonly entries: Entries | null;
  /** The entries the arming's first build gave, which fix the menu's items; null before it. */
  readonly opened: Entries | null;
}

/**
 * A store of the armed row menu, with no row armed.
 *
 * @param settle - The entries to show for a menu that opened with `opened`, given a later build.
 */
export const createArmedMenus = <Target, Entries>(
  settle: (opened: Entries, latest: Entries) => Entries,
): ArmedMenus<Target, Entries> => {
  let state: State<Target, Entries> = { arming: null, entries: null, opened: null };
  let presses = 0;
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
      // The same row shows its last entries until this press's build answers, so it never empties.
      presses += 1;
      set({
        arming: { row, target, press: presses },
        entries: state.arming?.row === row ? state.entries : null,
        opened: null,
      });
    },
    disarm: (row) => {
      if (state.arming?.row === row) set({ arming: null, entries: null, opened: null });
    },
    publish: (arming, entries) => {
      if (state.arming !== arming) return;

      if (state.opened === null) set({ arming, entries, opened: entries });
      else set({ arming, entries: settle(state.opened, entries), opened: state.opened });
    },
  };
};
