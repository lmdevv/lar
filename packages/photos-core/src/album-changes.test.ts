import { Conflict, Forbidden, NotFound } from "@lar-media/contracts/errors";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { AlbumId } from "./album";
import type { Album } from "./album";
import { PhotoId } from "./photo-id";
import { photo } from "./testing/collections";
import { undoList } from "./undo";

import { albumChangesOf, albumCommands } from "./album-changes";

const TRIP = { id: AlbumId.make("trip"), name: "Trip" };

/** The most photos an album holds. */
const MOST = 10_000;

const nameOf = (number: number): string => `photo${number}`;

const tilesOf = (...numbers: ReadonlyArray<number>) =>
  numbers.map((number) => photo({ id: nameOf(number) }));

/**
 * A server with one album, where all the photos are the person's own but those in `others`. It adds
 * all the photos of a call or none, as the core does.
 *
 * @param room - How many photos fit in it.
 */
const serverOf = (others: ReadonlySet<string> = new Set(), room = MOST) => {
  const held = new Set<string>();
  const calls: Array<number> = [];
  let access: Album["access"] | null = "owner";

  const enter = (ids: ReadonlyArray<string>): void => {
    calls.push(ids.length);

    if (access === null) throw new NotFound({ message: "No such album" });

    if (access === "viewer") throw new Forbidden({ message: "You can't change it" });
  };

  return {
    held,
    calls,
    turn: (next: typeof access): void => {
      access = next;
    },
    commands: {
      addPhotos: async ({ photoIds }: { readonly photoIds: ReadonlyArray<string> }) => {
        enter(photoIds);

        if (photoIds.some((id) => others.has(id))) throw new NotFound({ message: "No such photo" });

        const added = photoIds.filter((id) => !held.has(id));

        if (held.size + added.length > room) throw new Conflict({ message: "It is full" });

        for (const id of added) held.add(id);

        return added.map((id) => PhotoId.make(id));
      },
      removePhotos: async ({ photoIds }: { readonly photoIds: ReadonlyArray<string> }) => {
        enter(photoIds);

        return photoIds.filter((id) => held.delete(id)).map((id) => PhotoId.make(id));
      },
      get: async () => {
        if (access === null) throw new NotFound({ message: "No such album" });

        return {
          ...TRIP,
          owner: null,
          access,
          visibility: "private" as const,
          sharedWithPeople: true,
          count: access === "viewer" ? null : MOST - room + held.size,
          cover: null,
          updatedAt: 0,
        };
      },
    },
  };
};

const open = (...given: Parameters<typeof serverOf>) => {
  const server = serverOf(...given);
  const undos = undoList();
  const told: Array<{ readonly words: string; readonly isOffered: boolean }> = [];
  let undone: Promise<void> = Promise.resolve();

  const changes = albumChangesOf(albumCommands(server.commands), {
    start: (ids, onTaken) => {
      const change = undos.add(ids, (over) => {
        undone = over;
        onTaken(over);
      });

      return {
        turn: change.turn,
        again: change.again,
        say: (words, takeBack, offered = true) => {
          change.settle(takeBack);

          if (words !== null) told.push({ words, isOffered: takeBack !== null && offered });
        },
      };
    },
    trouble: (words, again) => told.push({ words, isOffered: again !== undefined }),
    describe: (cause) => (cause instanceof Error ? cause.message : "It failed"),
  });

  return {
    server,
    changes,
    told,
    words: () => told.map(({ words }) => words),
    undo: async (): Promise<void> => {
      undos.takeLatest();
      await undone;
    },
  };
};

const sorted = (ids: Iterable<string>): ReadonlyArray<string> => [...ids].toSorted();

describe("photos added to an album", () => {
  it("are 200 a call, and Undo takes them out", async () => {
    const { server, changes, told, undo } = open();
    const tiles = tilesOf(...Array.from({ length: 250 }, (_, number) => number));

    await changes.add(TRIP, tiles);
    expect(server.calls).toEqual([200, 50]);
    expect(server.held.size).toBe(250);
    expect(told).toEqual([{ words: "250 photos added to Trip", isOffered: true }]);

    await undo();
    expect(server.held.size).toBe(0);
    expect(told).toHaveLength(1);
  });

  it("come out again with Undo, and those that were there stay", async () => {
    const { server, changes, told, undo } = open();

    await changes.add(TRIP, tilesOf(1, 2));
    await changes.add(TRIP, tilesOf(1, 2, 3));
    expect(told.at(-1)).toEqual({ words: "Photo added to Trip", isOffered: true });

    await undo();
    expect(sorted(server.held)).toEqual([nameOf(1), nameOf(2)]);
  });

  it("change nothing when all were there, and Undo is for the change before", async () => {
    const { server, changes, told, undo } = open();

    await changes.add(TRIP, tilesOf(1));
    await changes.add(TRIP, tilesOf(1));
    expect(told.at(-1)).toEqual({ words: "Photo already in Trip", isOffered: false });
    await undo();
    expect(server.held.size).toBe(0);
  });

  it("leave out what is not ready", async () => {
    const { server, changes, words } = open();

    await changes.add(TRIP, [...tilesOf(1), photo({ id: nameOf(2), state: "processing" })]);
    expect(words()).toEqual(["Photo added to Trip, 1 not ready"]);
    expect([...server.held]).toEqual([nameOf(1)]);
  });

  it("fill the last room of an album, and one answer that it is full is enough", async () => {
    const { server, changes, told } = open(new Set(), 3);
    const tiles = tilesOf(...Array.from({ length: 200 }, (_, number) => number));
    const full = { words: "Trip is full. An album holds up to 10,000 photos", isOffered: false };

    await changes.add(TRIP, tiles);
    expect(server.held.size).toBe(3);
    expect(told).toEqual([{ words: "3 photos added to Trip", isOffered: true }, full]);

    server.calls.length = 0;
    told.length = 0;
    await changes.add(TRIP, tiles.slice(3));
    expect(told).toEqual([full]);
    expect(server.calls).toEqual([197]);
  });
});

describe("photos taken out of an album", () => {
  it("come back with Undo, but for those only others can put back", async () => {
    const theirs = nameOf(2);
    const { server, changes, told, words, undo } = open(new Set([theirs]));
    const tiles = [...tilesOf(1), photo({ id: theirs, inVault: false, lent: true })];

    for (const { id } of tiles) server.held.add(id);

    await changes.remove(TRIP, tiles);
    expect(server.held.size).toBe(0);
    expect(told).toEqual([{ words: "2 photos removed from Trip", isOffered: true }]);

    await undo();
    expect([...server.held]).toEqual([nameOf(1)]);
    expect(words().at(-1)).toBe("1 photo stays out. Only the person who added it can put it back");
  });

  it("offer no Undo when none can come back, and Ctrl+Z says why", async () => {
    const theirs = photo({ id: nameOf(2), inVault: false, lent: true });
    const { server, changes, told, words, undo } = open(new Set([theirs.id]));

    await changes.add(TRIP, tilesOf(1));
    server.held.add(theirs.id);
    await changes.remove(TRIP, [theirs]);
    expect(told.at(-1)).toEqual({ words: "Photo removed from Trip", isOffered: false });

    await undo();
    // The change before is left alone.
    expect([...server.held]).toEqual([nameOf(1)]);
    expect(words()).toHaveLength(3);
  });

  it("don't come back with Undo when someone else took them out first", async () => {
    const { server, changes, told, undo } = open();

    await changes.add(TRIP, tilesOf(1, 2));
    // This screen still shows both.
    server.held.delete(nameOf(1));
    await changes.remove(TRIP, tilesOf(1, 2));
    expect(told.at(-1)).toEqual({
      words: "Photo removed from Trip",
      isOffered: true,
    });
    await undo();
    expect([...server.held]).toEqual([nameOf(2)]);

    server.held.clear();
    await changes.remove(TRIP, tilesOf(2));
    expect(told.at(-1)).toEqual({ words: "Photo not in Trip any more", isOffered: false });
  });
});

describe("an album that is taken away", () => {
  it("stops a change at once, in words, and is not asked for each photo", async () => {
    const { server, changes, told, undo } = open();
    const tiles = tilesOf(...Array.from({ length: 100 }, (_, number) => number));

    await changes.add(TRIP, tiles);
    server.calls.length = 0;
    server.turn("viewer");
    await undo();
    expect(told.at(-1)).toEqual({ words: "You can only look at Trip now", isOffered: false });
    expect(server.held.size).toBe(100);

    server.turn(null);
    await changes.add(TRIP, tiles);
    expect(told.at(-1)).toEqual({ words: "Trip is gone", isOffered: false });
    expect(server.calls).toEqual([100, 100]);
  });
});

describe("any changes to an album, and Undo", () => {
  it("take back just what the change made last did, though the screen lags behind", async () => {
    const some = fc.uniqueArray(fc.integer({ min: 0, max: 5 }), { minLength: 1 });

    const step = fc.oneof(
      fc.record({ what: fc.constantFrom("add" as const, "remove" as const), on: some }),
      fc.record({ what: fc.constant("undo" as const) }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
        const { server, changes, undo } = open();
        const model = new Set<number>();
        /** What taking back each change must do to the model. */
        const backs: Array<() => void> = [];

        const all = (on: ReadonlyArray<number>, turn: "add" | "delete") => (): void => {
          for (const number of on) model[turn](number);
        };

        const take = async ([next, ...rest]: typeof steps): Promise<void> => {
          if (next === undefined) return;

          if (next.what === "undo") {
            backs.pop()?.();
            await undo();
          } else if (next.what === "add") {
            const added = next.on.filter((number) => !model.has(number));

            if (added.length > 0) backs.push(all(added, "delete"));

            all(added, "add")();
            await changes.add(TRIP, tilesOf(...next.on));
          } else {
            const there = next.on.filter((number) => model.has(number));

            if (there.length > 0) backs.push(all(there, "add"));

            all(there, "delete")();
            await changes.remove(TRIP, tilesOf(...next.on));
          }

          expect(sorted(server.held)).toEqual(sorted([...model].map(nameOf)));
          await take(rest);
        };

        await take(steps);
      }),
      { numRuns: 300 },
    );
  });
});
