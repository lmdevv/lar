import { describe, expect, it } from "vitest";

import { ariaKeyShortcuts, keyLabels } from "./keys";

describe("keyLabels", () => {
  it("draws modifiers as symbols on macOS", () => {
    expect(keyLabels("Alt+Enter", "mac")).toEqual(["⌥", "↵"]);
    expect(keyLabels("Shift+ArrowLeft", "mac")).toEqual(["⇧", "←"]);
    expect(keyLabels("Mod+Shift+K", "mac")).toEqual(["⇧", "⌘", "K"]);
  });

  it("names modifiers in words on Linux and Windows", () => {
    expect(keyLabels("Shift+Enter", "linux")).toEqual(["Shift", "↵"]);
    expect(keyLabels("Mod+Enter", "windows")).toEqual(["Ctrl", "↵"]);
  });

  it("names Space in words", () => {
    expect(keyLabels("Space", "mac")).toEqual(["Space"]);
  });

  it("gives every step of a sequence its own caps", () => {
    expect(keyLabels(["G", "Mod+K"], "mac")).toEqual(["G", "⌘", "K"]);
  });
});

describe("ariaKeyShortcuts", () => {
  it("spells out the platform's modifier", () => {
    expect(ariaKeyShortcuts("Mod+K", "mac")).toBe("Meta+K");
    expect(ariaKeyShortcuts("Mod+Shift+K", "windows")).toBe("Control+Shift+K");
  });

  it("leaves out sequences, which the attribute cannot express", () => {
    expect(ariaKeyShortcuts(["G", "H"], "mac")).toBeUndefined();
  });
});
