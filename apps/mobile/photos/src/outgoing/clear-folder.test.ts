import { describe, expect, it } from "vitest";

import { clearFolder, clearPartial } from "./clear-folder";

const refuse = (): never => {
  throw new Error("iOS does not delete it");
};

describe("a folder of files on their way out", () => {
  it("is deleted when it is there, and only then", () => {
    const deleted: Array<string> = [];

    clearFolder({ exists: true, delete: () => void deleted.push("there") });
    clearFolder({ exists: false, delete: () => void deleted.push("not there") });

    expect(deleted).toEqual(["there"]);
  });

  it("stops nothing when iOS does not delete it", () => {
    expect(() => clearFolder({ exists: true, delete: refuse })).not.toThrow();
  });
});

describe("what iOS left of files it did not load to their end", () => {
  it("is deleted, all of it, and nothing else in the folder", () => {
    const deleted: Array<string> = [];

    const fileOf = (name: string) => ({ name, delete: () => void deleted.push(name) });

    clearPartial({
      list: () => [
        fileOf("MediaCache"),
        fileOf("CFNetworkDownload_a1.tmp"),
        { name: "CFNetworkDownload_b2.tmp", delete: refuse },
        fileOf("My CFNetworkDownload_notes"),
        fileOf("CFNetworkDownload_c3.tmp"),
      ],
    });

    expect(deleted).toEqual(["CFNetworkDownload_a1.tmp", "CFNetworkDownload_c3.tmp"]);
  });

  it("stops nothing when the folder can't be read", () => {
    expect(() => clearPartial({ list: refuse })).not.toThrow();
  });
});
