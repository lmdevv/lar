import { describe, expect, it } from "vitest";

import { parseRadioView, readRadioView, writeRadioView } from "./view-preference";

const memoryStorage = () => {
  const entries = new Map<string, string>();

  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
  };
};

describe("radio view preference", () => {
  it("defaults to list when unset or unrecognized", () => {
    expect(parseRadioView(null)).toBe("list");
    expect(parseRadioView("")).toBe("list");
    expect(parseRadioView("grid")).toBe("list");
    expect(readRadioView(memoryStorage())).toBe("list");
  });

  it("remembers covers and list across reads", () => {
    const storage = memoryStorage();
    writeRadioView("covers", storage);
    expect(readRadioView(storage)).toBe("covers");
    writeRadioView("list", storage);
    expect(readRadioView(storage)).toBe("list");
  });

  it("falls back safely when storage throws", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };

    expect(readRadioView(broken)).toBe("list");
    expect(() => writeRadioView("covers", broken)).not.toThrow();
  });
});
