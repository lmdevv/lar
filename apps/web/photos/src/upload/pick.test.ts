import { describe, expect, it } from "vitest";

import { pick, pickDropped } from "./pick";
import type { Dropped, PickedFiles } from "./pick";

const never = new AbortController().signal;

/** What was found of all that was dropped. */
const pickAll = async (dropped: ReadonlyArray<Dropped>): Promise<PickedFiles> => {
  const all = await Array.fromAsync(pickDropped(dropped, never));

  return {
    files: all.flatMap(({ files }) => files),
    leftOut: all.flatMap(({ leftOut }) => leftOut),
    unopened: all.flatMap(({ unopened }) => unopened),
  };
};

const file = (name: string): Dropped => ({
  name,
  file: (found) => found(new File(["x"], name)),
});

const broken = (name: string): Dropped => ({
  name,
  file: (_, fail) => fail?.(new DOMException("Gone", "NotFoundError")),
});

/** A folder as a browser gives it: some of its entries at each read, and none at the last. */
const folder = (name: string, entries: ReadonlyArray<Dropped>, atOnce = 2): Dropped => ({
  name,
  createReader: () => {
    let read = 0;

    return {
      readEntries: (found) => {
        found(entries.slice(read, read + atOnce));
        read += atOnce;
      },
    };
  },
});

const names = (files: ReadonlyArray<File>): ReadonlyArray<string> => files.map(({ name }) => name);

describe("what is picked", () => {
  it("is the photos and videos, with the rest counted and hidden files passed over", () => {
    const found = ["a.JPG", "b.mov", "c.cr2", "notes.txt", "plain", ".DS_Store", "._a.jpg"];
    const { files, leftOut } = pick(found.map((name) => new File(["x"], name)));

    expect(names(files)).toEqual(["a.JPG", "b.mov", "c.cr2"]);
    expect(leftOut).toEqual(["notes.txt", "plain"]);
  });

  it("is all of a dropped folder and the folders in it, however many reads that takes", async () => {
    const many = Array.from({ length: 120 }, (_, index) => file(`${index}.jpg`));

    const { files, leftOut, unopened } = await pickAll([
      file("first.png"),
      folder(
        "Trip",
        [
          ...many,
          folder("Day 2", [file("last.mp4"), file("map.pdf")]),
          folder(".git", [file("x.jpg")]),
        ],
        100,
      ),
    ]);

    expect(names(files)).toEqual(["first.png", ...many.map(({ name }) => name), "last.mp4"]);
    expect(leftOut).toEqual(["map.pdf"]);
    expect(unopened).toEqual([]);
  });

  it("is given as it is found, and takes a file that comes without an entry", async () => {
    const found = pickDropped(
      [new File(["x"], "mail.jpg"), folder("Trip", [file("1.jpg"), file("2.jpg"), file("3.jpg")])],
      never,
    );

    expect((await Array.fromAsync(found)).map(({ files }) => names(files))).toEqual([
      ["mail.jpg"],
      ["1.jpg", "2.jpg"],
      ["3.jpg"],
    ]);
  });

  it("opens the files of a large folder some at a time", async () => {
    let opening = 0;
    let most = 0;

    const many = Array.from({ length: 1000 }, (_, index): Dropped => ({
      name: `${index}.jpg`,
      file: (found) => {
        opening += 1;
        most = Math.max(most, opening);
        setTimeout(() => {
          opening -= 1;
          found(new File(["x"], `${index}.jpg`));
        });
      },
    }));

    const { files } = await pickAll([folder("Trip", many, 1000)]);

    expect(files).toHaveLength(1000);
    expect(most).toBeLessThanOrEqual(100);
  });

  it("opens no more folders once nobody wants what is in them", async () => {
    const leaving = new AbortController();
    let opened = 0;

    const empty = Array.from({ length: 100 }, (_, index): Dropped => ({
      name: `${index}`,
      createReader: () => ({
        readEntries: (found) => {
          opened += 1;

          if (opened === 3) leaving.abort();

          found([]);
        },
      }),
    }));

    await Array.fromAsync(pickDropped([folder("Trip", empty, 100)], leaving.signal));
    expect(opened).toBe(3);
  });

  it("names what does not open, and goes on with the rest", async () => {
    const closed: Dropped = {
      name: "Locked",
      createReader: () => ({
        readEntries: (_, fail) => fail(new DOMException("No", "NotReadableError")),
      }),
    };

    const { files, unopened } = await pickAll([closed, broken("a.jpg"), file("b.jpg")]);

    expect(unopened).toEqual(["a.jpg", "Locked"]);
    expect(names(files)).toEqual(["b.jpg"]);
  });
});
