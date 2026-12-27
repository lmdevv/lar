import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PickedFiles } from "./pick";
import type { Sent } from "./sender";
import type { Trouble } from "./trouble";
import { AT_ONCE, openUploads } from "./uploads";
import type { Progress } from "./uploads";

const UPLOADED: Sent = { had: false, restored: false };

/** Why a file fails, and what that means for the others. */
class Failed extends Error {
  readonly trouble: Trouble;

  constructor(meets: Trouble["meets"], again = true) {
    super(meets);
    this.trouble = { why: meets, again, meets };
  }
}

/** One file the uploads have asked to be hashed or sent, and how that ends. */
interface Asked<A> {
  readonly file: File;
  readonly signal: AbortSignal;
  readonly end: (answer: A) => void;
  readonly fail: (cause: Error) => void;
}

interface Sending extends Asked<Sent> {
  readonly sha256: string;
  readonly progress: (bytes: number) => void;
  readonly away: () => void;
}

/** A question that is among `list` until it is answered. */
const ask = <A, Of extends Asked<A>>(
  list: Set<Of>,
  of: (asked: Asked<A>) => Of,
  file: File,
  signal: AbortSignal,
) => {
  const { promise, resolve, reject } = Promise.withResolvers<A>();

  const asked = of({
    file,
    signal,
    end: (answer) => {
      list.delete(asked);
      resolve(answer);
    },
    fail: (cause) => {
      list.delete(asked);
      reject(cause);
    },
  });

  list.add(asked);

  return { asked, promise };
};

/**
 * Uploads over a hasher and a server that do as a test says. A file's hash is the first letter of its
 * name. A file that is stopped ends at once while it is hashed, and when the test says so at the
 * server, which has it to give up first.
 */
const open = () => {
  const hashing = new Set<Asked<string>>();
  const sending = new Set<Sending>();
  /** How often a file was sent while one with its hash was. */
  let doubled = 0;

  const uploads = openUploads({
    hash: (file, signal) => {
      const { asked, promise } = ask<string, Asked<string>>(hashing, (each) => each, file, signal);

      signal.addEventListener("abort", () => asked.fail(new Error("Stopped")));

      return promise;
    },
    send: (file, sha256, { signal, onSent: progress, onAway: away }) => {
      if ([...sending].some((other) => other.sha256 === sha256)) doubled += 1;

      return ask<Sent, Sending>(
        sending,
        (each) => ({ ...each, sha256, progress, away }),
        file,
        signal,
      ).promise;
    },
    troubleOf: (cause) =>
      cause instanceof Failed ? cause.trouble : { why: "Broken", again: true, meets: "all" },
  });

  const now = (): Progress => {
    const progress = uploads.getSnapshot();

    if (progress === null) throw new Error("The uploads say nothing");

    return progress;
  };

  return { uploads, now, hashing, sending, doubled: () => doubled };
};

type World = ReturnType<typeof open>;

const nothing = (): void => {};

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));

afterEach(() => void vi.useRealTimers());

/** Lets every promise be heard that is settled, and what follows from it. */
const turn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve));

/** Lets everything happen that waits for nothing any more. */
const settle = async (): Promise<void> => {
  await turn();
  vi.runAllTimers();
  await turn();
};

const fileOf = (name: string, bytes = 1): File => new File([new Uint8Array(bytes)], name);

const filesOf = (files: ReadonlyArray<File>): ReadonlyArray<PickedFiles> => [
  { files, leftOut: [], unopened: [] },
];

const picked = (...names: ReadonlyArray<string>) => filesOf(names.map((name) => fileOf(name)));

/** More files of a size than are passed over at a time. */
const MANY = Array.from({ length: 60 }, () => ["d", 9] as const);

const sizedOf = (files: ReadonlyArray<readonly [name: string, bytes: number]>) =>
  filesOf(files.map(([name, bytes]) => fileOf(name, bytes)));

/** What a person dropped, in which a test finds files bit by bit until it ends it. */
const drop = () => {
  let isOver = false;
  let isLeft = false;
  let give: (some: ReadonlyArray<PickedFiles>) => void = nothing;
  let close = nothing;

  const found = new ReadableStream<PickedFiles>({
    start: (controller) => {
      give = (some) => {
        for (const each of some) controller.enqueue(each);
      };

      close = () => controller.close();
    },
    cancel: () => {
      isLeft = true;
    },
  });

  return {
    found,
    find: (some: ReadonlyArray<PickedFiles>): void => {
      if (!isOver && !isLeft) give(some);
    },
    end: (): void => {
      if (!isOver && !isLeft) close();

      isOver = true;
    },
    /** Whether whoever looked through it went away before its end. */
    isLeft: () => isLeft,
  };
};

const hashAll = async ({ hashing }: World): Promise<void> => {
  for (const { file, end } of hashing) end(file.name.slice(0, 1));

  await settle();
};

/** Has all that is asked for go well, until nothing is. */
const finish = async (world: World): Promise<void> => {
  await hashAll(world);

  for (const { end } of world.sending) end(UPLOADED);

  await settle();

  if (world.hashing.size + world.sending.size > 0) await finish(world);
};

/** How many files are not over, by the counts. */
const left = ({ total, uploaded, had, restored, stopped, failed }: Progress): number =>
  total - uploaded - had - restored - (stopped ?? 0) - failed;

const namesOf = ({ failures }: Progress): ReadonlyArray<string> =>
  failures.flatMap(({ names }) => names);

describe("uploads", () => {
  it("counts what became of each file, and names those that were not uploaded", async () => {
    const world = open();
    const files = ["a", "b", "c"].map((name) => fileOf(name));

    world.uploads.add(() => [{ files, leftOut: ["d.pdf", "e.txt"], unopened: ["Trip"] }]);
    await settle();
    await hashAll(world);

    const [a, b, c] = [...world.sending];

    a?.end(UPLOADED);
    b?.end({ had: true, restored: false });
    c?.end({ had: true, restored: true });
    await settle();

    expect(world.now()).toMatchObject({
      total: 4,
      uploaded: 1,
      had: 1,
      restored: 1,
      stopped: null,
      failed: 1,
      failures: [{ count: 1, names: ["Trip"], again: false }],
      leftOut: { count: 2, names: ["d.pdf", "e.txt"] },
      share: 1,
      going: false,
    });

    // What was left out of one pick is still there after the next, while that one goes.
    world.uploads.add(() => filesOf([fileOf("f")]));
    world.uploads.add(() => [{ files: [], leftOut: ["g.txt"], unopened: [] }]);
    await settle();
    world.uploads.add(() => [{ files: [], leftOut: ["h.txt"], unopened: [] }]);
    await settle();
    expect(world.now().leftOut).toEqual({ count: 2, names: ["g.txt", "h.txt"] });
  });

  it("shows the share of the files that is through, and of the one that is being sent", async () => {
    const world = open();

    world.uploads.add(() => filesOf([fileOf("a", 30), fileOf("b", 10)]));
    await settle();
    await hashAll(world);

    const [a, b] = [...world.sending];

    a?.progress(15);
    expect(world.now().share).toBeCloseTo(1 / 4);
    b?.end(UPLOADED);
    await settle();
    expect(world.now().share).toBeCloseTo(3 / 4);
  });

  it("is away while no file reaches the server, until one has more there", async () => {
    const world = open();

    world.uploads.add(() => picked("a", "b"));
    await settle();
    await hashAll(world);

    const [a, b] = [...world.sending];

    a?.progress(0);
    b?.away();
    expect(world.now().away).toBe(false);
    a?.away();
    expect(world.now()).toMatchObject({ away: true, going: true, failures: [] });
    a?.progress(1);
    expect(world.now().away).toBe(false);
    a?.away();
    a?.end(UPLOADED);
    await settle();
    expect(world.now().away).toBe(true);
    b?.end(UPLOADED);
    await settle();
    expect(world.now()).toMatchObject({ away: false, uploaded: 2, going: false });
  });

  it("goes on with files while more are looked for, and shows both", async () => {
    const world = open();
    const { found, find, end } = drop();

    world.uploads.add(() => found);
    expect(world.now()).toMatchObject({ total: 0, looking: true, going: true });
    find(picked("a"));
    await settle();
    await finish(world);
    expect(world.now()).toMatchObject({ total: 1, uploaded: 1, looking: true, going: true });
    find(picked("b", "c"));
    end();
    await settle();
    expect(world.now()).toMatchObject({ total: 3, looking: false, going: true });
    await finish(world);
    expect(world.now()).toMatchObject({ total: 3, uploaded: 3, going: false });
  });

  it("adds nothing of a drop that is still looked through when it is stopped", async () => {
    const world = open();
    const { found, find, end, isLeft } = drop();

    world.uploads.add(() => found);
    find(picked("a"));
    await settle();
    world.uploads.stop();
    expect(world.now()).toMatchObject({ total: 1, stopped: 1, looking: false, going: false });
    world.uploads.add(() => picked("z"));
    find(picked("b", "c"));
    await settle();
    expect(isLeft()).toBe(true);
    end();
    await finish(world);
    expect(world.now()).toMatchObject({ total: 1, uploaded: 1, stopped: null, going: false });
  });

  it("has something to say of a drop with nothing in it, and of one stopped before a file", async () => {
    const world = open();

    expect(world.uploads.getSnapshot()).toBeNull();
    world.uploads.add(() => []);
    await settle();
    expect(world.now()).toMatchObject({ total: 0, stopped: null, going: false });
    world.uploads.add(() => drop().found);
    world.uploads.stop();
    expect(world.now()).toMatchObject({ total: 0, stopped: 0, going: false });
  });

  it("leaves out what would only meet the same, and goes on with the rest", async () => {
    const world = open();
    const sizes = [5, 1, 1, 9, 5, 4, 4];

    world.uploads.add(() => filesOf(sizes.map((bytes, index) => fileOf(`${index}`, bytes))));
    await settle();
    await hashAll(world);
    [...world.sending][0]?.fail(new Failed("larger"));
    await settle();

    expect(namesOf(world.now())).toEqual(["0", "4"]);
    expect(world.now().going).toBe(true);
    [...world.sending][0]?.fail(new Failed("all"));
    await finish(world);
    // Three were in hand already when the one beside them failed.
    expect(world.now()).toMatchObject({ uploaded: 3, failed: 4, going: false });
    expect(namesOf(world.now())).toEqual(["0", "4", "1", "6"]);
  });

  it("sends nothing found later that would only meet the same, until it is tried again", async () => {
    const world = open();
    const { found, find } = drop();

    world.uploads.add(() => found);
    find(picked("a", "b"));
    await settle();
    await hashAll(world);

    const [a, b] = [...world.sending];

    a?.fail(new Failed("all"));
    await settle();
    // What another in hand meets does not let smaller files through again.
    b?.fail(new Failed("larger"));
    await settle();
    find([...picked("c"), ...filesOf([fileOf("d", 0)])]);
    await settle();
    expect(world.hashing.size).toBe(0);
    expect(world.now()).toMatchObject({ total: 4, failed: 4, looking: true });
    world.uploads.tryAgain();
    find(picked("e"));
    await settle();
    expect([...world.hashing].map(({ file }) => file.name)).toEqual(["a", "c", "d", "b"]);
  });

  it("counts every file that was stopped, also when some were tried again", async () => {
    const world = open();

    world.uploads.add(() => picked("a", "b", "c"));
    await settle();
    await hashAll(world);
    [...world.sending][0]?.fail(new Failed("none"));
    await settle();
    world.uploads.stop();
    expect(world.now()).toMatchObject({ total: 3, stopped: 2, failed: 1 });
    world.uploads.tryAgain();
    // What was stopped is no part of what goes now.
    expect(world.now()).toMatchObject({ total: 3, stopped: 2, failed: 0, share: 0 });
    await settle();
    [...world.hashing][0]?.end("a");
    await settle();
    [...world.sending].at(-1)?.progress(0.5);
    expect(world.now().share).toBeCloseTo(1 / 2);
    world.uploads.stop();
    expect(world.now()).toMatchObject({ total: 3, stopped: 3, failed: 0, going: false });
  });

  it("lets the page draw between many files that have no room, and tries them all again", async () => {
    const world = open();
    let sizes = 0;

    const files = Array.from({ length: 1000 }, (_, index) => {
      const file = fileOf(`${index % 7}`);

      Object.defineProperty(file, "size", {
        get: () => {
          sizes += 1;

          return 1;
        },
      });

      return file;
    });

    world.uploads.add(() => filesOf(files));
    await settle();
    // Only a file in hand is asked for its size.
    expect(sizes).toBe(0);
    await hashAll(world);
    [...world.sending][0]?.fail(new Failed("larger"));
    await turn();

    let most = sizes;

    const passAll = async (): Promise<void> => {
      if (left(world.now()) < AT_ONCE) return;

      const before = sizes;

      vi.runOnlyPendingTimers();
      most = Math.max(most, sizes - before);
      await passAll();
    };

    await passAll();
    expect(most).toBeLessThan(files.length / 4);
    expect(world.now()).toMatchObject({ failed: 1000 - AT_ONCE + 1, going: true });
    expect(world.now().failures[0]?.names).toHaveLength(50);
    world.uploads.tryAgain();
    await finish(world);
    expect(world.now()).toMatchObject({ total: 1000, uploaded: 1000, failed: 0 });
  });

  it("tries again what may go through, after what waits", async () => {
    const world = open();
    const asked = () => [...world.hashing, ...world.sending].map(({ file }) => file.name);

    world.uploads.add(() => picked("a", "b", "c", "d", "e", "f", "g"));
    await settle();
    await hashAll(world);

    const [a, b, c, d] = [...world.sending];

    a?.fail(new Failed("none"));
    b?.fail(new Failed("none", false));
    await settle();
    expect(world.now().share).toBeCloseTo(2 / 7);
    world.uploads.tryAgain();
    expect(namesOf(world.now())).toEqual(["b"]);
    expect(world.now().share).toBeCloseTo(1 / 7);
    c?.end(UPLOADED);
    await settle();
    expect(asked()).toEqual(["e", "f", "g", "d"]);
    d?.end(UPLOADED);
    await settle();
    expect(asked()).toEqual(["e", "f", "g", "a"]);
    await finish(world);
    expect(world.now()).toMatchObject({ total: 7, uploaded: 6, going: false });
  });

  it("begins a new count once all is over, and keeps the files that failed", async () => {
    const world = open();

    world.uploads.add(() => picked("a", "b"));
    await settle();
    await hashAll(world);
    [...world.sending][0]?.fail(new Failed("none"));
    await finish(world);
    world.uploads.add(() => picked("c"));
    await settle();
    expect(world.now()).toMatchObject({ total: 2, uploaded: 0, share: 0.5 });
    world.uploads.clear();
    expect(world.now()).toMatchObject({ total: 2, going: true });
    world.uploads.tryAgain();
    await finish(world);
    expect(world.now()).toMatchObject({ total: 2, uploaded: 2 });
    world.uploads.clear();
    expect(world.uploads.getSnapshot()).toBeNull();
  });

  it("forgets the files that failed once it is closed", async () => {
    const world = open();

    world.uploads.add(() => picked("a"));
    await settle();
    await hashAll(world);
    [...world.sending][0]?.fail(new Failed("none"));
    await settle();
    world.uploads.clear();
    world.uploads.add(() => picked("b"));
    await settle();
    expect(world.now()).toMatchObject({ total: 1, failed: 0, failures: [] });
  });

  it("does not send a file again that is still being given up, and hears no more of it", async () => {
    const world = open();

    world.uploads.add(() => picked("a"));
    await settle();
    await hashAll(world);
    world.uploads.stop();

    const [stopped] = [...world.sending];

    expect(stopped?.signal.aborted).toBe(true);
    expect(world.now()).toMatchObject({ stopped: 1, going: false, away: false });

    const over = world.now();

    stopped?.progress(1);
    stopped?.away();
    expect(world.now()).toBe(over);
    world.uploads.add(() => picked("a"));
    await settle();
    await hashAll(world);
    expect([...world.sending]).toEqual([stopped]);
    stopped?.fail(new Error("Stopped"));
    await settle();
    expect(world.sending.size).toBe(1);
    await finish(world);
    expect(world.now()).toMatchObject({ total: 1, uploaded: 1, stopped: null });
  });

  it("does not send a file that was stopped while it waited for another with the same bytes", async () => {
    const world = open();

    world.uploads.add(() => picked("a", "a"));
    await settle();
    await hashAll(world);
    world.uploads.stop();
    [...world.sending][0]?.fail(new Error("Stopped"));
    await settle();
    expect(world.sending.size).toBe(0);
  });

  it("keeps its counts through any order of events", async () => {
    const nth = fc.nat({ max: AT_ONCE - 1 });
    const name = fc.constantFrom("a", "b", "c", "d");
    const some = fc.array(fc.tuple(name, fc.integer({ min: 1, max: 9 })), { maxLength: 6 });

    const files = fc.oneof(
      { weight: 4, arbitrary: some },
      { weight: 1, arbitrary: fc.constant(MANY) },
    );

    const event = fc.oneof(
      fc.record({ kind: fc.constant("add" as const), files }),
      fc.record({ kind: fc.constant("find" as const), nth, files }),
      fc.record({
        kind: fc.constantFrom(
          "hash" as const,
          "unread" as const,
          "sent" as const,
          "away" as const,
          "found" as const,
        ),
        nth,
      }),
      fc.record({
        kind: fc.constant("progress" as const),
        nth,
        share: fc.integer({ max: 10, min: 0 }),
      }),
      fc.record({
        kind: fc.constant("fail" as const),
        nth,
        meets: fc.constantFrom("none" as const, "larger" as const, "all" as const),
        again: fc.boolean(),
      }),
      fc.record({
        kind: fc.constantFrom(
          "again" as const,
          "stop" as const,
          "clear" as const,
          "drop" as const,
          "draw" as const,
        ),
      }),
    );

    type Event = typeof event extends fc.Arbitrary<infer Of> ? Of : never;

    const a: Event = { kind: "add", files: [["a", 5]] };
    const full: Event = { kind: "fail", nth: 0, meets: "larger", again: true };
    const hash: Event = { kind: "hash", nth: 0 };

    const orders: ReadonlyArray<ReadonlyArray<Event>> = [
      // Stopped while two folders are read.
      [{ kind: "drop" }, { kind: "drop" }, { kind: "stop" }, a],
      // A new pick once the disk was full.
      [a, hash, full, a],
      // Stopped while files are passed over.
      [a, hash, { kind: "add", files: MANY }, full, { kind: "stop" }, a],
    ];

    await fc.assert(
      fc.asyncProperty(fc.array(event, { maxLength: 40, size: "max" }), async (events) => {
        const world = open();
        const { uploads, hashing, sending } = world;
        /** What was dropped and is still looked through. */
        let drops: ReadonlyArray<ReturnType<typeof drop>> = [];
        /** How many files there have been since the count began, with those that failed before. */
        let total = 0;
        /** The size from which files would only meet what one of them met. */
        let refused = Infinity;
        /** The most files that can have failed. */
        let failed = 0;
        const seen = new Set<Asked<string>>();

        const begin = (): void => {
          const progress = uploads.getSnapshot();

          if (progress?.going === true) return;

          total = progress?.failed ?? 0;
          refused = Infinity;
        };

        const act = (each: Event): void => {
          switch (each.kind) {
            case "add":
              begin();
              total += each.files.length;

              return uploads.add(() => sizedOf(each.files));
            case "find": {
              const looked = drops[each.nth];

              if (looked !== undefined) total += each.files.length;

              return looked?.find(sizedOf(each.files));
            }

            case "drop": {
              const dropped = drop();

              begin();
              drops = [...drops, dropped];

              return uploads.add(() => dropped.found);
            }

            case "found":
              drops[each.nth]?.end();
              drops = drops.filter((_, index) => index !== each.nth);

              return undefined;
            case "hash": {
              const asked = [...hashing][each.nth];

              return asked?.end(asked.file.name);
            }

            case "unread": {
              const asked = [...hashing][each.nth];

              if (asked?.signal.aborted === false) failed += 1;

              return asked?.fail(new Failed("none", false));
            }

            case "sent":
              return [...sending][each.nth]?.end(UPLOADED);
            case "away":
              return [...sending][each.nth]?.away();
            case "progress": {
              const asked = [...sending][each.nth];

              return asked?.progress((asked.file.size * each.share) / 10);
            }

            case "fail": {
              const asked = [...sending][each.nth];

              if (asked?.signal.aborted === false) {
                failed += 1;

                if (each.meets === "all") refused = 0;

                if (each.meets === "larger") refused = Math.min(refused, asked.file.size);
              }

              return asked?.fail(new Failed(each.meets, each.again));
            }

            case "again":
              // It is offered only beside files that failed.
              if ((uploads.getSnapshot()?.failed ?? 0) === 0) return undefined;

              refused = Infinity;

              return uploads.tryAgain();
            case "stop":
              drops = [];

              return uploads.stop();
            case "clear":
              return uploads.clear();
            case "draw":
              return void vi.runOnlyPendingTimers();
          }
        };

        const check = (): void => {
          const progress = uploads.getSnapshot();
          const live = [...hashing, ...sending].filter(({ signal }) => !signal.aborted);

          expect(world.doubled()).toBe(0);
          expect(live.length).toBeLessThanOrEqual(AT_ONCE);

          // No file is begun that would only meet the same, and none fails without a reason.
          for (const asked of hashing) {
            if (!seen.has(asked)) expect(asked.file.size).toBeLessThan(refused);

            seen.add(asked);
          }

          if (refused === Infinity) expect(progress?.failed ?? 0).toBeLessThanOrEqual(failed);

          failed = progress?.failed ?? 0;

          if (progress === null) {
            expect(live).toEqual([]);

            return;
          }

          const isLooking = drops.length > 0;

          // Each file is in one count, or waits or is in hand.
          expect(progress.total).toBe(total);
          expect(left(progress)).toBeGreaterThanOrEqual(live.length);
          expect(progress.looking).toBe(isLooking);
          expect(progress.going).toBe(isLooking || left(progress) > 0);
          // Something is always under way while files are left: one in hand, being given up, or to be
          // passed over once the page has drawn.
          expect(left(progress) === 0 || hashing.size + sending.size + vi.getTimerCount() > 0).toBe(
            true,
          );
          expect(progress.share).toBeGreaterThanOrEqual(0);
          expect(progress.share).toBeLessThanOrEqual(1);
          expect(progress.away && !progress.going).toBe(false);

          if (!progress.going)
            expect(progress.share).toBe(total === (progress.stopped ?? 0) ? 0 : 1);
        };

        const run = async ([first, ...rest]: ReadonlyArray<Event>): Promise<void> => {
          if (first === undefined) return;

          act(first);
          await turn();
          check();
          await run(rest);
        };

        await run(events);

        for (const each of drops) each.end();

        drops = [];
        await settle();

        const before = uploads.getSnapshot();

        await finish(world);
        check();

        if (before === null) return;

        const after = world.now();

        // Those that wait may still be passed over for what one of them met.
        expect(after.uploaded + after.failed).toBe(before.uploaded + before.failed + left(before));
        expect(after.going).toBe(false);
      }),
      { numRuns: 300, examples: orders.map((order) => [[...order]]) },
    );
  });
});
