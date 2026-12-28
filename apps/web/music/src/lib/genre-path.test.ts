import { assert, property, string } from "fast-check";
import { describe, expect, it } from "vitest";

import { genreOfPath, genrePath } from "./genre-path";

const NAMES = [
  "Hip Hop",
  "AC/DC",
  "100%",
  "%2F",
  "?",
  "#",
  ".",
  "..",
  "Vol.1",
  "~_~",
  "🎸 Rock 👩‍🎤",
  "موسيقى",
  "<b>x</b>",
  "語".repeat(96),
];

describe("genrePath", () => {
  it.each(NAMES)("brings %s back from an address, after a reload and a copied link", (name) => {
    const url = new URL(`https://lar.test/music/genres/${genrePath(name)}`);
    const copied = new URL(url.href);

    expect(copied.pathname.split("/")).toHaveLength(4);
    expect(copied.search + copied.hash).toBe("");

    const segment = copied.pathname.split("/").at(-1) ?? "";

    expect(genreOfPath(segment)).toBe(name);
    expect(genreOfPath(decodeURIComponent(segment))).toBe(name);
  });

  it("writes nothing a router, a proxy, or a file server reads as its own", () => {
    assert(
      property(string({ unit: "binary", minLength: 1 }), (name) => {
        expect(genrePath(name)).toMatch(/^[A-Za-z0-9_~-]+$/u);
        expect(genreOfPath(genrePath(name))).toBe(name);
      }),
      { numRuns: 1000 },
    );
  });

  it("reads a name typed by hand as itself", () => {
    expect(genreOfPath("rock")).toBe("rock");
    expect(genreOfPath("Hip Hop")).toBe("Hip Hop");
    expect(genreOfPath("100%")).toBe("100%");
    expect(genreOfPath("a~zz")).toBe("a~zz");
    expect(genreOfPath("a~ff")).toBe("a~ff");
  });
});
