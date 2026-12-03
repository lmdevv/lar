import { describe, expect, it } from "vitest";

import { nextThemeChoice, parseThemeChoice } from "./theme";

describe("theme choice", () => {
  it("follows the system unless light or dark is stored", () => {
    expect(parseThemeChoice(null)).toBe("auto");
    expect(parseThemeChoice("")).toBe("auto");
    expect(parseThemeChoice("sepia")).toBe("auto");
    expect(parseThemeChoice("light")).toBe("light");
    expect(parseThemeChoice("dark")).toBe("dark");
  });

  it("cycles from the system's to light, dark, and back", () => {
    expect(nextThemeChoice("auto")).toBe("light");
    expect(nextThemeChoice("light")).toBe("dark");
    expect(nextThemeChoice("dark")).toBe("auto");
  });
});
