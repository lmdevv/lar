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
  it("defaults to covers when unset or unrecognized", () => {
    expect(parseRadioView(null)).toBe("covers");
    expect(parseRadioView("")).toBe("covers");
    expect(parseRadioView("grid")).toBe("covers");
    expect(readRadioView(memoryStorage())).toBe("covers");
  });

  it("remembers list and covers across reads", () => {
    const storage = memoryStorage();
    writeRadioView("list", storage);
    expect(readRadioView(storage)).toBe("list");
    writeRadioView("covers", storage);
    expect(readRadioView(storage)).toBe("covers");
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

    expect(readRadioView(broken)).toBe("covers");
    expect(() => writeRadioView("list", broken)).not.toThrow();
  });
});
