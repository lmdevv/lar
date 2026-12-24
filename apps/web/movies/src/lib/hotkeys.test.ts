import { keyLabels } from "@lar-media/ui/components/keys";
import { formatHotkey, parseHotkey } from "@tanstack/hotkeys";
import type { Hotkey } from "@tanstack/hotkeys";
import { describe, expect, it } from "vitest";

import { HOTKEYS } from "./hotkeys";
import type { HotkeyId } from "./hotkeys";

const labels = (id: HotkeyId, platform: "mac" | "linux" = "linux") =>
  keyLabels(HOTKEYS[id].defaultHotkey, platform);

describe("HOTKEYS", () => {
  it("opens the command menu with ⌘K on macOS and Ctrl K elsewhere", () => {
    expect(labels("command-menu.toggle", "mac")).toEqual(["⌘", "K"]);
    expect(labels("command-menu.toggle", "linux")).toEqual(["Ctrl", "K"]);
  });

  it("maps the player's sleep timer, picture in picture, and stream info keys", () => {
    expect(labels("player.skip-or-sleep")).toEqual(["S"]);
    expect(labels("player.undo-skip")).toEqual(["U"]);
    expect(labels("player.sleep-timer")).toEqual(["Shift", "S"]);
    expect(labels("player.picture-in-picture")).toEqual(["P"]);
    expect(labels("player.stream-info")).toEqual(["I"]);
  });

  it("maps the player's track, episode, chapter, speed, room, segment, and cast keys", () => {
    expect(labels("player.subtitles")).toEqual(["C"]);
    expect(labels("player.subtitles-toggle")).toEqual(["Shift", "C"]);
    expect(labels("player.next-episode")).toEqual(["Ctrl", "]"]);
    expect(labels("player.episodes")).toEqual(["E"]);
    expect(labels("player.chapters")).toEqual(["B"]);
    expect(labels("player.speed")).toEqual(["V"]);
    expect(labels("player.watch-together")).toEqual(["W"]);
    expect(labels("player.edit-segments")).toEqual(["X"]);
    expect(labels("player.cast")).toEqual(["D"]);
  });
});

const SCREEN_NAMES = ["browsing", "title page", "player", "command menu"] as const;

type Screen = (typeof SCREEN_NAMES)[number];

const SCREENS: Readonly<Record<Screen, ReadonlyArray<string>>> = {
  browsing: ["Everywhere", "Browsing"],
  "title page": ["Everywhere", "Browsing", "Title page"],
  player: ["Everywhere", "Player"],
  "command menu": ["Everywhere", "Command menu"],
};

const PLATFORMS = ["mac", "linux"] as const;

const steps = (hotkey: Hotkey, platform: (typeof PLATFORMS)[number]): ReadonlyArray<string> => {
  const parsed = parseHotkey(hotkey, platform);

  return (Array.isArray(parsed) ? parsed : [parsed]).map((chord) => formatHotkey(chord));
};

const collide = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean => {
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];

  return short.every((chord, index) => chord === long[index]);
};

const collisions = (screen: Screen): ReadonlyArray<string> => {
  const groups = SCREENS[screen];
  const live = Object.values(HOTKEYS).filter((hotkey) => groups.includes(hotkey.meta?.group ?? ""));

  return PLATFORMS.flatMap((platform) =>
    live.flatMap((left, index) =>
      live
        .slice(index + 1)
        .filter((right) =>
          collide(steps(left.defaultHotkey, platform), steps(right.defaultHotkey, platform)),
        )
        .map((right) => `${platform}: ${left.id} and ${right.id}`),
    ),
  );
};

describe("shortcuts on one screen", () => {
  it("puts every shortcut on some screen", () => {
    const groups = new Set<string>(Object.values(SCREENS).flat());

    for (const hotkey of Object.values(HOTKEYS)) {
      expect(groups.has(hotkey.meta?.group ?? ""), hotkey.id).toBe(true);
    }
  });

  it.each(SCREEN_NAMES)("never share keys on the %s screen", (screen) => {
    expect(collisions(screen)).toEqual([]);
  });

  it("counts the same keys and a sequence's first key as collisions", () => {
    expect(collide(steps("G", "mac"), steps(["G", "H"], "mac"))).toBe(true);
    expect(collide(steps("Mod+K", "linux"), steps("Control+K", "linux"))).toBe(true);
    expect(collide(steps("Mod+K", "mac"), steps("Control+K", "mac"))).toBe(false);
    expect(collide(steps(["G", "H"], "mac"), steps(["G", "L"], "mac"))).toBe(false);
  });
});
