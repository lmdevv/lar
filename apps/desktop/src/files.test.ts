import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readTextFile, replaceFile } from "./files";

const directories: Array<string> = [];

const makeDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "lar-desktop-files-"));

  directories.push(directory);

  return directory;
};

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("readTextFile", () => {
  it("reads a file, and null when there is none", () => {
    const directory = makeDirectory();

    writeFileSync(join(directory, "settings.json"), "{}\n");

    expect(readTextFile(join(directory, "settings.json"))).toBe("{}\n");
    expect(readTextFile(join(directory, "missing.json"))).toBeNull();
    expect(readTextFile(directory)).toBeNull();
  });
});

describe("replaceFile", () => {
  it("creates the folder and replaces the file whole, leaving nothing beside it", () => {
    const directory = join(makeDirectory(), "Lar Movies");
    const path = join(directory, "settings.json");

    replaceFile(path, "first");
    replaceFile(path, "second");

    expect(readdirSync(directory)).toStrictEqual(["settings.json"]);
    expect(readFileSync(path, "utf8")).toBe("second");
  });

  it("keeps the old file and cleans up when the new one can't take its place", () => {
    const directory = makeDirectory();
    const path = join(directory, "settings.json");

    mkdirSync(path);
    writeFileSync(join(path, "keep"), "old");

    expect(() => replaceFile(path, "new")).toThrow();
    expect(readdirSync(directory)).toStrictEqual(["settings.json"]);
    expect(readFileSync(join(path, "keep"), "utf8")).toBe("old");
  });
});
