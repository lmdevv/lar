import { resolvePlatformHotkey } from "@tanstack/hotkeys";
import type { AppHotkey, Hotkey } from "@tanstack/hotkeys";

/** One line of the shortcuts list: an action and every key that runs it. */
interface ShortcutRow {
  readonly name: string;
  readonly hotkeys: ReadonlyArray<Hotkey>;
}

/** A titled part of the shortcuts list, such as the player's keys. */
export interface ShortcutGroup {
  readonly group: string;
  readonly rows: ReadonlyArray<ShortcutRow>;
}

/**
 * The shortcuts list Settings shows: groups and their actions in the order they are first declared,
 * with an action declared twice in a group (the same name) on one row that names both keys.
 * Unbound shortcuts are left out.
 */
export const shortcutSheet = (
  hotkeys: ReadonlyArray<Pick<AppHotkey, "id" | "hotkey" | "meta">>,
): ReadonlyArray<ShortcutGroup> => {
  const groups = new Map<string, Map<string, Array<Hotkey>>>();

  for (const { id, hotkey, meta } of hotkeys) {
    const resolved = resolvePlatformHotkey(hotkey);

    if (resolved === null) continue;

    const group = meta?.group ?? "";
    const name = meta?.name ?? id;
    const rows = groups.get(group) ?? new Map<string, Array<Hotkey>>();

    groups.set(group, rows);
    rows.set(name, [...(rows.get(name) ?? []), resolved]);
  }

  return [...groups].map(([group, rows]) => ({
    group,
    rows: [...rows].map(([name, keys]) => ({ name, hotkeys: keys })),
  }));
};
