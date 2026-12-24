import type { ReactNode } from "react";

import type { HOTKEYS } from "@/lib/hotkeys";

/**
 * The `HOTKEYS` ids of the key combinations that run the selected row's actions, in priority
 * order: Enter is the primary action; Mod, Shift, and Alt with Enter are secondary actions.
 */
export const CHORDS = [
  "command-menu.enter",
  "command-menu.mod-enter",
  "command-menu.shift-enter",
  "command-menu.alt-enter",
] as const satisfies ReadonlyArray<keyof typeof HOTKEYS>;

export type Chord = (typeof CHORDS)[number];

/** One action for the selected row, run from the footer, shortcuts popup, or its chord. */
export interface MenuAction {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly disabled?: boolean;
  /** Whether the action is still running; it can't run again until it settles. */
  readonly pending?: boolean;
  readonly run: () => void;
}

/**
 * The selected row's actions by the chord that runs them, so buttons, chords, and the shortcuts
 * popup share one registry. Enter is the primary action, and clicking the row runs it.
 */
export type ChordActions = Readonly<Partial<Record<Chord, MenuAction>>>;

/** An ordered chord/action pair present on a {@link ChordActions} registry. */
export interface ChordActionEntry {
  readonly chord: Chord;
  readonly action: MenuAction;
}

/** Every declared action in {@link CHORDS} order. */
export const chordEntries = (actions: ChordActions): ReadonlyArray<ChordActionEntry> => {
  const entries: Array<ChordActionEntry> = [];

  for (const chord of CHORDS) {
    const action = actions[chord];

    if (action !== undefined) entries.push({ chord, action });
  }

  return entries;
};

/** The action `chord` runs, or null when there is none or it is disabled or still running. */
export const runnableAction = (actions: ChordActions, chord: Chord): MenuAction | null => {
  const action = actions[chord];

  return action === undefined || action.disabled === true || action.pending === true
    ? null
    : action;
};
