import { afterEach, describe, expect, it, vi } from "vitest";

import { readStorage, writeStorage } from "./browser-storage";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser storage helpers", () => {
  it("reads and writes values through window.localStorage", () => {
    const entries = new Map<string, string>();

    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => {
          entries.set(key, value);
        },
      },
    });

    expect(readStorage("pref")).toBeNull();
    writeStorage("pref", "list");
    expect(readStorage("pref")).toBe("list");
    writeStorage("pref", "covers");
    expect(readStorage("pref")).toBe("covers");
  });

  it("falls back safely when window is missing or storage throws", () => {
    expect(readStorage("pref")).toBeNull();
    expect(() => writeStorage("pref", "list")).not.toThrow();

    vi.stubGlobal("window", {
      localStorage: {
        getItem: () => {
          throw new Error("denied");
        },
        setItem: () => {
          throw new Error("denied");
        },
      },
    });

    expect(readStorage("pref")).toBeNull();
    expect(() => writeStorage("pref", "list")).not.toThrow();
  });
});
