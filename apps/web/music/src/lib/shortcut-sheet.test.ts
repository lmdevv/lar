import { describe, expect, it } from "vitest";

import { HOTKEYS } from "./hotkeys";
import { shortcutSheet } from "./shortcut-sheet";

const sheet = shortcutSheet(Object.values(HOTKEYS));

describe("shortcutSheet", () => {
  it("lists each action once per group, with both keys of an action that has two", () => {
    const player = sheet.find(({ group }) => group === "Player");

    expect(player?.rows.find(({ name }) => name === "Next song")?.hotkeys).toEqual([
      "]",
      "Shift+ArrowRight",
    ]);
    expect(player?.rows.find(({ name }) => name === "Previous song")?.hotkeys).toEqual([
      "[",
      "Shift+ArrowLeft",
    ]);

    for (const { rows } of sheet) {
      const names = rows.map(({ name }) => name);

      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("lists every declared shortcut, in declaration order", () => {
    const listed = sheet.flatMap(({ rows }) => rows.flatMap(({ hotkeys }) => hotkeys));

    expect(listed).toHaveLength(Object.keys(HOTKEYS).length);
    expect(sheet.map(({ group }) => group)).toEqual([
      "Player",
      "Browsing",
      "Album, playlist, or artist page",
      "Command menu",
      "Track menu",
    ]);
  });

  it("keeps an action's keys apart when another group names an action the same", () => {
    const shuffles = sheet.flatMap(({ group, rows }) =>
      rows.filter(({ name }) => name === "Shuffle").map(({ hotkeys }) => ({ group, hotkeys })),
    );

    expect(shuffles).toEqual([
      { group: "Player", hotkeys: ["S"] },
      { group: "Album, playlist, or artist page", hotkeys: ["Shift+Enter"] },
    ]);
  });

  it("leaves out an unbound shortcut", () => {
    expect(
      shortcutSheet([
        { id: "a", hotkey: null, meta: { name: "A", group: "G" } },
        { id: "b", hotkey: "B", meta: { name: "B", group: "G" } },
      ]),
    ).toEqual([{ group: "G", rows: [{ name: "B", hotkeys: ["B"] }] }]);
  });
});
