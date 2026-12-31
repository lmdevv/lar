import { Conflict, NotFound, Unauthenticated } from "@lar-media/contracts/errors";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { PhotoId } from "./photo-id";
import type { Tile } from "./tile";

import { changesOf } from "./changes";
import { undoList } from "./undo";

type Shelf = "archive" | "timeline" | "trash";

const REFUSED = "Restore a photo from the trash before you archive it";

const AWAY = "Sign in again";

const nameOf = (number: number): string => `photo${number}`;

const tileOf = (id: string, own: Partial<Tile> = {}): Tile => ({
  id,
  kind: "photo",
  takenAt: 0,
  tie: id,
  width: 4,
  height: 3,
  durationMs: null,
  live: false,
  blur: null,
  favorite: false,
  state: "ready",
  inVault: true,
  lent: false,
  goesAt: null,
  thumb: null,
  preview: null,
  ...own,
});

/**
 * A server with a vault of `count` photos, which changes all the photos of a call or none, as the
 * core's commands do.
 */
const vaultOf = (count: number) => {
  const shelves = new Map<string, Shelf>(
    Array.from({ length: count }, (_, number) => [nameOf(number), "timeline"]),
  );

  const trashedFrom = new Map<string, Shelf>();
  const favorites = new Set<string>();
  const calls: Array<number> = [];
  let answers = Number.POSITIVE_INFINITY;
  let waiting: Promise<void> = Promise.resolve();
  /** What lets each waiting call go, the oldest first; null while none has to wait for its turn. */
  let turns: Array<() => void> | null = null;

  /**
   * Runs `change` on each photo, and answers the ones it says it changed. With `refusesTrash`, none
   * of them may be in the trash.
   */
  const call = async (
    ids: ReadonlyArray<string>,
    change: (id: string) => boolean,
    refusesTrash = false,
  ) => {
    calls.push(ids.length);

    const turn = Promise.withResolvers<void>();

    if (turns === null) turn.resolve();
    else turns.push(turn.resolve);

    await turn.promise;
    await waiting;

    if (calls.length > answers) throw new Unauthenticated({ message: AWAY });

    if (ids.some((id) => !shelves.has(id))) throw new NotFound({ message: "No such photo" });

    if (refusesTrash && ids.some((id) => shelves.get(id) === "trash")) {
      throw new Conflict({ message: REFUSED });
    }

    return ids.flatMap((id) => (change(id) ? [PhotoId.make(id)] : []));
  };

  /** Moves the photos that `goes` gives a shelf to, and answers where each of them is now. */
  const move = async (
    ids: ReadonlyArray<string>,
    goes: (from: Shelf, id: string) => Shelf | null,
    refusesTrash = false,
  ) => {
    const change = (id: string): boolean => {
      const from = shelves.get(id);
      const shelf = from === undefined ? null : goes(from, id);

      if (shelf === null || shelf === from) return false;

      if (shelf === "trash" && from !== undefined) trashedFrom.set(id, from);

      shelves.set(id, shelf);

      return true;
    };

    const moved = await call(ids, change, refusesTrash);

    return moved.map((id) => ({ id, shelf: shelves.get(id) ?? "timeline" }));
  };

  return {
    shelves,
    favorites,
    /** How many photos each call was for. */
    calls,
    /** Answers the next `more` calls, and fails the ones after them. */
    answer: (more: number): void => {
      answers = calls.length + more;
    },
    /** Keeps the next calls waiting until what it returns is called. */
    hold: (): (() => void) => {
      const { promise, resolve } = Promise.withResolvers<void>();

      waiting = promise;

      return () => {
        waiting = Promise.resolve();
        resolve();
      };
    },
    /**
     * Keeps each call from now on waiting, until what it returns is called for it, which says whether
     * one was waiting.
     */
    holdEach: (): (() => boolean) => {
      const held: Array<() => void> = [];

      turns = held;

      return () => {
        const next = held.shift();

        next?.();

        return next !== undefined;
      };
    },
    on: (shelf: Shelf): ReadonlyArray<string> =>
      [...shelves].flatMap(([id, at]) => (at === shelf ? [id] : [])),
    commands: {
      archive: ({
        photoIds,
        archived,
      }: {
        readonly photoIds: ReadonlyArray<string>;
        readonly archived: boolean;
      }) => move(photoIds, () => (archived ? "archive" : "timeline"), true),
      trash: ({
        photoIds,
        from,
      }: {
        readonly photoIds: ReadonlyArray<string>;
        readonly from?: Shelf;
      }) => move(photoIds, (shelf) => (from === undefined || from === shelf ? "trash" : null)),
      restore: ({ photoIds }: { readonly photoIds: ReadonlyArray<string> }) =>
        move(photoIds, (shelf, id) =>
          shelf === "trash" ? (trashedFrom.get(id) ?? "timeline") : null,
        ),
      favorite: ({
        photoIds,
        favorite,
      }: {
        readonly photoIds: ReadonlyArray<string>;
        readonly favorite: boolean;
      }) =>
        call(
          photoIds,
          (id) => {
            if (!favorite) return favorites.delete(id);

            const isNew = !favorites.has(id);

            favorites.add(id);

            return isNew;
          },
          favorite,
        ),
    },
  };
};

/** Opens a vault, and keeps what the person is told of the changes to it. */
const open = (count: number) => {
  const vault = vaultOf(count);
  const told: Array<{ readonly words: string; readonly answer: (() => void) | undefined }> = [];

  const undos = undoList();
  /** What takes each change back, in the order they were made. */
  const takeBacks: Array<() => void> = [];
  /** Done once each Undo so far is. */
  let undone: Promise<void> = Promise.resolve();

  const changes = changesOf(vault.commands, {
    start: (ids, onTaken) => {
      const change = undos.add(ids, (over) => {
        undone = over;
        onTaken(over);
      });

      takeBacks.push(change.takeBack);

      return {
        turn: change.turn,
        again: change.again,
        say: (words, takeBack) => {
          const isOffered = change.settle(takeBack);

          if (words !== null && (isOffered || takeBack === null)) {
            told.push({ words, answer: isOffered ? change.takeBack : undefined });
          }
        },
      };
    },
    trouble: (words, again) => told.push({ words, answer: again }),
    describe: (cause) => (cause instanceof Error ? cause.message : "It failed"),
  });

  return {
    vault,
    changes,
    undoLatest: undos.takeLatest,
    takeBacks,
    undone: () => undone,
    words: () => told.map(({ words }) => words),
    /** Presses the button of the message with these words. */
    press: (words: string): void => {
      const said = told.findLast((message) => message.words === words);

      if (said?.answer === undefined) throw new Error(`Nothing to press on "${words}"`);

      said.answer();
    },
    /** Whether the last message has a button. */
    offers: () => told.at(-1)?.answer !== undefined,
    tiles: Array.from({ length: count }, (_, number) => tileOf(nameOf(number))),
  };
};

/** Lets everything that waits for no answer go on. */
const breathe = (): Promise<void> => new Promise((done) => setImmediate(done));

describe("changes to photos", () => {
  it("change 200 photos a call, and are taken back whole", async () => {
    const { vault, changes, tiles, words, press } = open(450);

    await changes.trash(tiles);
    expect(vault.calls).toEqual([200, 200, 50]);
    expect(vault.on("trash")).toHaveLength(450);
    expect(words()).toEqual(["450 photos moved to the trash"]);

    press("450 photos moved to the trash");
    await expect.poll(() => vault.on("timeline")).toHaveLength(450);
    expect(vault.calls).toEqual([200, 200, 50, 200, 200, 50]);
    expect(words()).toHaveLength(1);
  });

  it("take back only what they changed when they stopped halfway, and go on with the rest", async () => {
    const { vault, changes, tiles, words, press } = open(450);

    vault.answer(1);
    await changes.archive(tiles, true);
    expect(words()).toEqual(["200 photos archived", AWAY]);
    expect(vault.on("archive")).toHaveLength(200);

    vault.answer(9);
    press("200 photos archived");
    await expect.poll(() => vault.on("archive")).toEqual([]);

    press(AWAY);
    await expect.poll(() => vault.on("archive")).toHaveLength(250);
    expect(words().at(-1)).toBe("250 photos archived");
    // The change and what stopped it, the 200 taken back, and the rest.
    expect(vault.calls).toEqual([200, 200, 200, 200, 50]);
  });

  it("take back what they still can, and say how many changed since or are gone", async () => {
    const { vault, changes, tiles, words, press, offers } = open(5);

    await changes.archive(tiles, true);
    vault.shelves.set(nameOf(1), "trash");
    vault.shelves.delete(nameOf(4));
    press("5 photos archived");
    await expect.poll(words).toHaveLength(3);
    expect(vault.on("timeline")).toEqual([nameOf(0), nameOf(2), nameOf(3)]);
    expect(vault.on("trash")).toEqual([nameOf(1)]);
    expect(words().slice(1)).toEqual([
      "1 photo changed since, so it stays as it is",
      "1 photo is gone",
    ]);
    expect(offers()).toBe(false);
  });

  it("bring back from an emptied trash what is still there", async () => {
    const { vault, changes, tiles, words, press } = open(4);

    await changes.trash(tiles);

    for (const number of [0, 2, 3]) vault.shelves.delete(nameOf(number));

    press("4 photos moved to the trash");
    await expect.poll(words).toEqual(["4 photos moved to the trash", "3 photos are gone"]);
    expect(vault.on("timeline")).toEqual([nameOf(1)]);
  });

  it("change the photos they can, and say why not the rest", async () => {
    const { vault, changes, tiles, words, offers } = open(3);

    vault.shelves.set(nameOf(1), "trash");
    await changes.archive(tiles, true);
    expect(vault.on("archive")).toEqual([nameOf(0), nameOf(2)]);
    expect(words()).toEqual(["2 photos archived", `1 photo stays as before. ${REFUSED}`]);
    expect(offers()).toBe(false);
  });

  it("say how many the server refused", async () => {
    const { vault, changes, tiles, words } = open(5);

    for (const number of [0, 1, 3]) vault.shelves.set(nameOf(number), "trash");

    await changes.archive(tiles, true);
    expect(words()).toEqual(["2 photos archived", `3 photos stay as before. ${REFUSED}`]);
  });

  it("say why one stopped, and try it again", async () => {
    const { vault, changes, tiles, words, press } = open(1);

    vault.answer(0);
    vault.shelves.set(nameOf(0), "trash");
    await changes.restore(tiles);
    expect(words()).toEqual([AWAY]);

    vault.answer(1);
    press(AWAY);
    await expect.poll(words).toEqual([AWAY, "Photo restored"]);
  });

  it("try to take one back again when it was stopped", async () => {
    const { vault, changes, tiles, words, press } = open(1);

    await changes.trash(tiles);
    vault.answer(0);
    press("Photo moved to the trash");
    await expect.poll(words).toEqual(["Photo moved to the trash", AWAY]);

    vault.answer(1);
    press(AWAY);
    await expect.poll(() => vault.on("timeline")).toHaveLength(1);
  });

  it("take back only the rest when taking back stopped halfway", async () => {
    const { vault, changes, tiles, words, press } = open(450);

    await changes.trash(tiles);
    vault.answer(1);
    press("450 photos moved to the trash");
    await expect.poll(words).toEqual(["450 photos moved to the trash", AWAY]);
    expect(vault.on("timeline")).toHaveLength(200);
    // One that is back already goes to the archive meanwhile, and stays there.
    vault.shelves.set(nameOf(0), "archive");

    vault.answer(9);
    vault.calls.length = 0;
    press(AWAY);
    await expect.poll(() => vault.on("trash")).toEqual([]);
    expect(vault.calls).toEqual([200, 50]);
    expect(vault.on("archive")).toEqual([nameOf(0)]);
    expect(words()).toHaveLength(2);
  });

  it("take back only what they did, whatever the page last knew of the photos", async () => {
    const { vault, changes, tiles, words, press } = open(3);

    // The page has none of them as a favorite, or in the trash.
    vault.favorites.add(nameOf(0));
    await changes.favorite(tiles, true);
    expect(words()).toEqual(["2 photos added to favorites"]);
    press("2 photos added to favorites");
    await expect.poll(() => [...vault.favorites]).toEqual([nameOf(0)]);

    vault.shelves.set(nameOf(1), "trash");
    await changes.trash(tiles);
    expect(words().at(-1)).toBe("2 photos moved to the trash");
    press("2 photos moved to the trash");
    await expect.poll(() => vault.on("timeline")).toHaveLength(2);
    expect(vault.on("trash")).toEqual([nameOf(1)]);
  });

  it("put a photo back in the trash only from where it was restored to", async () => {
    const { vault, changes, tiles, words, press } = open(3);

    vault.shelves.set(nameOf(2), "archive");
    await changes.trash(tiles);
    await changes.restore(tiles);
    expect(vault.on("archive")).toEqual([nameOf(2)]);
    // Another tab archives one of them.
    vault.shelves.set(nameOf(0), "archive");
    press("3 photos restored");
    await expect.poll(() => vault.on("trash")).toEqual([nameOf(1), nameOf(2)]);
    expect(vault.on("archive")).toEqual([nameOf(0)]);
    expect(words().at(-1)).toBe("1 photo changed since, so it stays as it is");
  });

  it("say so and offer nothing when the photos were as asked already", async () => {
    const { vault, changes, tiles, words, offers, undoLatest } = open(2);

    await changes.archive([tileOf(nameOf(0))], true);
    vault.shelves.set(nameOf(1), "trash");
    await changes.trash(tiles.slice(1));
    expect(words().at(-1)).toBe("Photo already in the trash");
    expect(offers()).toBe(false);

    // It did nothing, so the change made last is the one before it.
    undoLatest();
    await expect.poll(() => vault.on("timeline")).toEqual([nameOf(0)]);
    expect(vault.on("trash")).toEqual([nameOf(1)]);
  });

  it("are undone from the last one made, which may still be on its way", async () => {
    const { vault, changes, tiles, words, undoLatest } = open(3);
    const [first, second, third] = tiles.map((tile) => [tile]);

    if (first === undefined || second === undefined || third === undefined)
      throw new Error("three");

    await changes.archive(first, true);
    await changes.archive(second, true);

    const answer = vault.hold();
    const going = changes.trash(third);

    undoLatest();
    undoLatest();
    await Promise.resolve();
    expect(vault.on("archive")).toEqual([nameOf(0), nameOf(1)]);
    answer();
    await going;
    await expect.poll(() => vault.on("timeline")).toEqual([nameOf(1), nameOf(2)]);
    expect(vault.on("archive")).toEqual([nameOf(0)]);
    // The one taken back before it was done has no message.
    expect(words()).toEqual(["Photo archived", "Photo archived"]);
  });

  it("of one photo are undone one after the other, though the last is still on its way", async () => {
    const { vault, changes, tiles, words, undoLatest } = open(1);

    await changes.archive(tiles, true);

    const answer = vault.hold();
    const going = changes.trash(tiles);

    undoLatest();
    undoLatest();
    // What does not wait has gone by now.
    await new Promise((done) => setTimeout(done));
    answer();
    await going;
    await expect.poll(() => vault.on("timeline")).toEqual([nameOf(0)]);
    expect(words()).toEqual(["Photo archived"]);
    // To the archive, to the trash, and back the same way.
    expect(vault.calls).toEqual([1, 1, 1, 1]);
  });

  it("are undone once, however often Undo is pressed", async () => {
    const { vault, changes, tiles, press } = open(1);

    await changes.trash(tiles);
    press("Photo moved to the trash");
    press("Photo moved to the trash");
    await expect.poll(() => vault.on("timeline")).toHaveLength(1);
    await new Promise((done) => setTimeout(done));
    expect(vault.calls).toEqual([1, 1]);
  });

  it("leave a library's photos where they are, and say so", async () => {
    const { vault, changes, words, press } = open(4);

    const tiles = [0, 1, 2].map((number) => tileOf(nameOf(number), { inVault: number === 0 }));

    await changes.trash(tiles);
    expect(vault.on("trash")).toEqual([nameOf(0)]);
    expect(words()).toEqual(["Photo moved to the trash, 2 library photos stay"]);
    press("Photo moved to the trash, 2 library photos stay");
    await expect.poll(() => vault.on("trash")).toEqual([]);

    await changes.archive(tiles.slice(0, 2), true);
    expect(vault.on("archive")).toEqual([nameOf(0)]);
    expect(words().at(-1)).toBe("Photo archived, 1 library photo stays");

    await changes.favorite([...tiles, tileOf(nameOf(3), { state: "processing" })], true);
    expect([...vault.favorites]).toEqual([nameOf(0), nameOf(1), nameOf(2)]);
    expect(words().at(-1)).toBe("3 photos added to favorites, 1 not ready");
  });

  it("turn a heart from what was last asked of it, though no answer is here yet", async () => {
    const { vault, changes, tiles, undoLatest } = open(1);
    const [tile] = tiles;

    if (tile === undefined) throw new Error("one");

    const answer = vault.hold();
    const turns = [changes.turnFavorite(tile), changes.turnFavorite(tile)];

    answer();
    await Promise.all(turns);
    expect([...vault.favorites]).toEqual([]);

    const answerAll = vault.hold();
    const more = [1, 2, 3].map(() => changes.turnFavorite(tile));

    answerAll();
    await Promise.all(more);
    expect([...vault.favorites]).toEqual([tile.id]);

    // The last of them is taken back, and what the page shows counts again after that.
    undoLatest();
    await expect.poll(() => vault.favorites.size).toBe(0);
    await changes.turnFavorite(tile);
    expect([...vault.favorites]).toEqual([tile.id]);
  });

  it("leave a heart as it was last asked to be, in any order of presses, undos, and answers", async () => {
    const step = fc.record({
      what: fc.constantFrom("press", "press", "press", "undo", "undo", "answer", "answer"),
      at: fc.nat(1),
    });

    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 14 }), async (steps) => {
        const { vault, changes, words, undoLatest } = open(2);
        const answerNext = vault.holdEach();
        const wishes = [false, false];
        /** The presses that Undo can take back. */
        const made: Array<{ readonly at: number; readonly favorite: boolean }> = [];

        const press = (at: number): void => {
          const id = nameOf(at);
          const favorite = wishes[at] !== true;

          wishes[at] = favorite;
          made.push({ at, favorite });
          // The page shows what the server has answered by now.
          void changes.turnFavorite(tileOf(id, { favorite: vault.favorites.has(id) }));
        };

        const undo = (): void => {
          const last = made.pop();

          if (last !== undefined) wishes[last.at] = !last.favorite;

          undoLatest();
        };

        const take = async ([next, ...rest]: typeof steps): Promise<void> => {
          if (next === undefined) return;

          if (next.what === "press") press(next.at);
          else if (next.what === "undo") undo();
          else answerNext();

          await breathe();
          await take(rest);
        };

        await take(steps);
        // No step makes more than one call.
        await take(steps.map(() => ({ what: "answer", at: 0 })));
        expect([0, 1].map((at) => vault.favorites.has(nameOf(at)))).toEqual(wishes);
        expect(words()).toEqual([]);
      }),
      { numRuns: 1000 },
    );
  });

  it("leave the photos as if each was answered before the next, however many calls it takes", async () => {
    /** Two photos by themselves, and more than one call takes. */
    const groups = [[0], [1], Array.from({ length: 201 }, (_, number) => number + 2)];

    const step = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          what: fc.constantFrom("archive", "unarchive", "trash", "restore", "like", "unlike"),
          on: fc.subarray(groups, { minLength: 1 }),
        }),
      },
      { weight: 2, arbitrary: fc.record({ what: fc.constant("undo"), nth: fc.nat() }) },
      { weight: 4, arbitrary: fc.record({ what: fc.constant("answer") }) },
    );

    type Step = typeof step extends fc.Arbitrary<infer Each> ? Each : never;

    /** Takes the steps with a server that answers at once, or only when a step has it do so. */
    const leftBy = async (steps: ReadonlyArray<Step>, isSlow: boolean) => {
      const { vault, changes, tiles, takeBacks, undone } = open(203);
      const answerNext = isSlow ? vault.holdEach() : () => false;
      let going = 0;

      const follow = async (over: Promise<void>): Promise<void> => {
        going += 1;
        await over;
        going -= 1;
      };

      const change = (what: string, some: ReadonlyArray<Tile>): Promise<void> => {
        if (what === "trash") return changes.trash(some);

        if (what === "restore") return changes.restore(some);

        return what === "like" || what === "unlike"
          ? changes.favorite(some, what === "like")
          : changes.archive(some, what === "archive");
      };

      const take = async ([next, ...rest]: ReadonlyArray<Step>): Promise<void> => {
        if (next === undefined) return;

        if ("on" in next) {
          void follow(
            change(
              next.what,
              next.on.flat().flatMap((number) => tiles[number] ?? []),
            ),
          );
        } else if ("nth" in next) {
          takeBacks[next.nth % Math.max(1, takeBacks.length)]?.();
          void follow(undone());
        } else answerNext();

        await (isSlow ? breathe() : settle());
        await take(rest);
      };

      /** Answers one call after the other until none comes any more. */
      const settle = async (): Promise<void> => {
        const wasWaiting = answerNext();

        await breathe();

        if (wasWaiting) await settle();
      };

      await take(steps);
      await settle();
      // Nothing waits for something that never comes.
      expect(going).toBe(0);

      return { shelves: [...vault.shelves], favorites: [...vault.favorites].toSorted() };
    };

    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12 }), async (steps) => {
        expect(await leftBy(steps, true)).toEqual(await leftBy(steps, false));
      }),
      { numRuns: 300 },
    );
  });

  it("keep the order of a photo when Undo goes on with the rest", async () => {
    const { vault, changes, tiles, words, press } = open(450);

    await changes.trash(tiles);
    vault.answer(1);
    press("450 photos moved to the trash");
    await expect.poll(words).toHaveLength(2);
    vault.answer(9);
    press(AWAY);
    await changes.trash(tiles.slice(-1));
    expect(vault.on("trash")).toEqual([nameOf(449)]);
  });

  it("wait for none that is for other photos", async () => {
    const { vault, changes, tiles } = open(450);

    vault.holdEach();
    void changes.trash(tiles.slice(0, 449));
    void changes.trash(tiles.slice(449));
    await expect.poll(() => vault.calls).toEqual([200, 1]);
  });

  it("have a heart that Undo leaves alone turn from what is shown", async () => {
    const { vault, changes, tiles, undoLatest } = open(2);

    vault.favorites.add(nameOf(0));
    await changes.favorite(tiles, true);

    // The first was a favorite before, so taking the change back asks nothing of it.
    const answer = vault.hold();

    undoLatest();

    const turning = changes.turnFavorite(tileOf(nameOf(0), { favorite: true }));

    answer();
    await turning;
    expect([...vault.favorites]).toEqual([]);
  });

  it("turn a heart without a word, unless it can't be turned", async () => {
    const { vault, changes, words, offers, undoLatest } = open(1);

    await changes.turnFavorite(tileOf(nameOf(0)));
    expect([...vault.favorites]).toEqual([nameOf(0)]);
    undoLatest();
    await expect.poll(() => vault.favorites.size).toBe(0);
    expect(words()).toEqual([]);

    vault.shelves.clear();
    await changes.turnFavorite(tileOf(nameOf(0), { favorite: true }));
    expect(words()).toEqual(["1 photo stays as before. No such photo"]);
    expect(offers()).toBe(false);
  });
});
