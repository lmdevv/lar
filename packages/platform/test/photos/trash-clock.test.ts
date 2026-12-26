import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  GAP_MAX_MS,
  TRASH_MS,
  agedBy,
  caughtUp,
  continued,
  goesAt,
  goesOn,
  livedBy,
  noted,
  restoredAt,
  startedAt,
  trashClockOf,
} from "../../convex/photos/trashClock";
import type { TrashState } from "../../convex/photos/trashClock";
import { trashTime } from "../../convex/photos/life";

const HOUR_MS = 60 * 60 * 1000;

const DAY_MS = 24 * HOUR_MS;

/** 1 January 2026, in UTC. */
const START = 1_767_225_600_000;

/** Time the server was off between two notes of its clock that do not show it. */
interface Outage {
  /** How many notes there were before it. */
  readonly after: number;
  readonly ms: number;
}

/** What had truly happened to a server by some moment. */
interface Past {
  /** How long it had been up. */
  readonly up: number;
  /** How often its clock had been set. */
  readonly sets: number;
  /** How often its trash's clock had been noted. */
  readonly notes: number;
  /** How long it had been off since the last of those notes. */
  readonly off: number;
}

/** A photo in the trash, with the server's past as it was put there, or as a restore brought it back. */
interface Trashed {
  readonly trashedAt: number;
  readonly since: Past;
}

/** A photo that the daily run deleted, by the time it had been in the trash. */
interface Deleted {
  /** How long the server was up. */
  readonly up: number;
  /** How long it was off with no way to tell from the notes. */
  readonly unseen: number;
  /** How often its clock was set. */
  readonly sets: number;
}

/** A server's trash, as its database holds it and as it truly is. */
interface World extends Past {
  readonly state: TrashState;
  readonly photos: ReadonlyArray<Trashed>;
  /** What the server's clock says. */
  readonly clock: number;
  readonly outages: ReadonlyArray<Outage>;
  readonly backup: Pick<World, "state" | "photos">;
  readonly deleted: ReadonlyArray<Deleted>;
}

type PlainStep = "note" | "trash" | "takeOut" | "run" | "backUp" | "restoreBackup";

type Step =
  /**
   * The server is up, with a note every hour, which is where its cron runs. A run after each finds
   * every photo as early as one can.
   */
  | { readonly kind: "days"; readonly hours: number }
  /** It is up, and no note comes. */
  | { readonly kind: "up"; readonly ms: number }
  | { readonly kind: "off"; readonly ms: number }
  | { readonly kind: "set"; readonly by: number }
  | { readonly kind: PlainStep };

const anew: World = {
  state: startedAt(START),
  photos: [],
  clock: START,
  up: 0,
  sets: 0,
  notes: 0,
  off: 0,
  outages: [],
  backup: { state: startedAt(START), photos: [] },
  deleted: [],
};

const pass = (world: World, ms: number): World => ({
  ...world,
  clock: world.clock + ms,
  up: world.up + ms,
});

const pastOf = ({ up, sets, notes, off }: World): Past => ({ up, sets, notes, off });

/**
 * The outage since the last note, where the server's clock is no more than `GAP_MAX_MS` further on
 * than it was then: only so can it look like time the server was up.
 */
const unseenIn = ({ state, clock, notes, off }: World): ReadonlyArray<Outage> => {
  const moved = clock - state.notedAt;

  return moved >= 0 && moved <= GAP_MAX_MS ? [{ after: notes, ms: off }] : [];
};

/** The world after a note of its clock. */
const withNote = (world: World, state: TrashState): World => ({
  ...world,
  state,
  notes: world.notes + 1,
  off: 0,
  outages: world.off === 0 ? world.outages : [...world.outages, ...unseenIn(world)],
});

const hourly = (state: TrashState, now: number): TrashState =>
  noted(state, { lived: state.lived, now, run: "run" });

const note = (world: World): World => withNote(world, hourly(world.state, world.clock));

/** How long the server was off since then with no way to tell: `GAP_MAX_MS` at most between notes. */
const unseenSince = (world: World, since: Past): number =>
  [...world.outages, ...unseenIn(world)]
    .filter(({ after }) => after >= since.notes)
    .reduce((sum, { after, ms }) => {
      const length = after === since.notes ? ms - since.off : ms;

      return sum + Math.min(length, GAP_MAX_MS);
    }, 0);

const runOf = (world: World): World => {
  const due = agedBy(trashClockOf(world.state, {}), livedBy(world.state, world.clock));
  const gone = world.photos.filter(({ trashedAt }) => due !== null && trashedAt <= due);

  return {
    ...world,
    photos: world.photos.filter((photo) => !gone.includes(photo)),
    deleted: [
      ...world.deleted,
      ...gone.map(({ since }) => ({
        up: world.up - since.up,
        unseen: unseenSince(world, since),
        sets: world.sets - since.sets,
      })),
    ],
  };
};

/**
 * The world once a backup is back. Any of its photos may have been taken out since the backup, so
 * each is to have its 30 days from here.
 */
const restoredIn = (world: World): World => {
  const restored = withNote(world, restoredAt(world.backup.state, world.clock));

  return {
    ...restored,
    photos: world.backup.photos.map(({ trashedAt }) => ({ trashedAt, since: pastOf(restored) })),
  };
};

const trashedIn = (world: World): World => {
  const state = caughtUp(world.state, world.clock);
  const now = state === world.state ? world : withNote(world, state);

  return {
    ...now,
    photos: [...now.photos, { trashedAt: livedBy(state, now.clock), since: pastOf(now) }],
  };
};

const plain: Readonly<Record<PlainStep, (world: World) => World>> = {
  note,
  trash: trashedIn,
  takeOut: (world) => ({ ...world, photos: world.photos.slice(1) }),
  run: runOf,
  backUp: (world) => ({ ...world, backup: { state: world.state, photos: world.photos } }),
  restoreBackup: restoredIn,
};

const after = (world: World, step: Step): World => {
  if (step.kind === "days") {
    return Array.from({ length: step.hours }).reduce<World>(
      (now) => runOf(note(pass(now, HOUR_MS))),
      world,
    );
  }

  if (step.kind === "up") return pass(world, step.ms);

  if (step.kind === "off") {
    return { ...world, clock: world.clock + step.ms, off: world.off + step.ms };
  }

  if (step.kind === "set") {
    return { ...world, clock: world.clock + step.by, sets: world.sets + 1 };
  }

  return plain[step.kind](world);
};

/** When a photo trashed as the clock started goes. */
const goesFrom = (state: TrashState): number => goesAt(trashClockOf(state, {}), START);

const live = (steps: ReadonlyArray<Step>, from: World = anew): World => steps.reduce(after, from);

/** What a run deletes of a photo trashed an hour less than 30 days and one outage before it. */
const deletedAfterOutage = (ms: number): ReadonlyArray<Deleted> =>
  live([
    { kind: "trash" },
    { kind: "days", hours: TRASH_MS / HOUR_MS - 1 },
    { kind: "off", ms },
    { kind: "note" },
    { kind: "run" },
  ]).deleted;

/** Weeks and hours of a server whose clock is set by one of `sets` now and then. */
const steps = (sets: fc.Arbitrary<number>): fc.Arbitrary<ReadonlyArray<Step>> =>
  fc
    .array(
      fc.oneof(
        {
          weight: 4,
          arbitrary: fc.record({
            kind: fc.constant("days" as const),
            hours: fc.oneof(fc.integer({ min: 1, max: 48 }), fc.integer({ min: 600, max: 800 })),
          }),
        },
        fc.record({
          kind: fc.constant("up" as const),
          ms: fc.integer({ min: 0, max: 3 * HOUR_MS }),
        }),
        {
          weight: 2,
          arbitrary: fc.record({
            kind: fc.constant("off" as const),
            ms: fc.oneof(
              fc.integer({ min: 0, max: 60 * DAY_MS }),
              fc.integer({ min: 0, max: 2 * GAP_MAX_MS }),
            ),
          }),
        },
        { weight: 2, arbitrary: fc.record({ kind: fc.constant("set" as const), by: sets }) },
        {
          weight: 6,
          arbitrary: fc.record({
            kind: fc.constantFrom(
              "note" as const,
              "trash" as const,
              "trash" as const,
              "run" as const,
              "run" as const,
              "takeOut" as const,
              "backUp" as const,
              "restoreBackup" as const,
            ),
          }),
        },
      ),
      { minLength: 10, maxLength: 60, size: "max" },
    )
    .map((all) => all.concat({ kind: "run" }));

const time = fc.integer({ min: 0, max: 100 * DAY_MS });

/** Random pasts of a server that each property goes through. */
const RUNS = 1500;

/** That no photo is deleted early in any such past, but for `allowed` of what the notes missed. */
const expectNoneEarly = (
  sets: fc.Arbitrary<number>,
  allowed: (deleted: Deleted) => number,
): void => {
  let deleted = 0;

  fc.assert(
    fc.property(steps(sets), (all) => {
      const world = live(all);

      deleted += world.deleted.length;
      expect(world.deleted.filter((one) => one.up + allowed(one) < TRASH_MS)).toEqual([]);
    }),
    { numRuns: RUNS },
  );
  expect(deleted).toBeGreaterThan(100);
};

describe("the time a photo has in the trash", { timeout: 60_000 }, () => {
  it("is 30 days of the server being up, or off with no way to tell, however its clock is set", () => {
    // By 4 hours or a multiple, so no two of these add up to a change too small to be noticed.
    const sets = fc.integer({ min: -2400, max: 2400 }).map((n) => n * 4 * HOUR_MS);

    expectNoneEarly(sets, ({ unseen }) => unseen);
  });

  it("is short by at most an hour and a half for each time the clock is set by less than that", () => {
    const sets = fc.integer({ min: -3 * HOUR_MS, max: 3 * HOUR_MS });

    expectNoneEarly(sets, (one) => one.unseen + one.sets * GAP_MAX_MS);
  });

  it("counts an outage that no note was missing for, and no longer one", () => {
    expect(deletedAfterOutage(HOUR_MS - 1)).toEqual([]);
    expect(deletedAfterOutage(HOUR_MS)).toMatchObject([
      { up: TRASH_MS - HOUR_MS, unseen: HOUR_MS, sets: 0 },
    ]);
    expect(deletedAfterOutage(GAP_MAX_MS)).toHaveLength(1);
    expect(deletedAfterOutage(GAP_MAX_MS + 1)).toEqual([]);
  });

  it("counts for a photo put there while the clock was wrong from when it was", () => {
    const world = live([
      { kind: "up", ms: 80 * 60_000 },
      { kind: "set", by: DAY_MS },
      { kind: "trash" },
      { kind: "set", by: -DAY_MS },
      { kind: "note" },
      { kind: "days", hours: 30 * 24 - 1 },
      { kind: "run" },
    ]);

    expect(world.deleted).toEqual([]);
    expect(live([{ kind: "days", hours: 1 }, { kind: "run" }], world).deleted).toMatchObject([
      { up: TRASH_MS, unseen: 0, sets: 1 },
    ]);
  });

  it("gives photos put there one after another times of their own, also while the clock is wrong", () => {
    const world = live([
      { kind: "set", by: -DAY_MS },
      { kind: "trash" },
      { kind: "up", ms: 1 },
      { kind: "trash" },
      { kind: "set", by: 2 * DAY_MS },
      { kind: "trash" },
      { kind: "up", ms: GAP_MAX_MS },
      { kind: "trash" },
    ]);

    // The clock was set again, so the time between the second and the third is not known.
    expect(world.photos.map(({ trashedAt }) => trashedAt - START)).toEqual([0, 1, 0, GAP_MAX_MS]);
  });

  it("ends 30 days after on a server that stays on", () => {
    const steady = live([{ kind: "trash" }, { kind: "days", hours: 30 * 24 - 1 }, { kind: "run" }]);

    expect(steady.deleted).toEqual([]);
    expect(live([{ kind: "days", hours: 1 }, { kind: "run" }], steady).deleted).toMatchObject([
      { up: TRASH_MS, unseen: 0, sets: 0 },
    ]);
  });

  it("starts for photos that were there before the clock when it does", () => {
    const old = { trashedAt: START - 400 * DAY_MS, since: pastOf(anew) };
    const upgraded = { ...anew, photos: [old] };

    expect(live([{ kind: "run" }], upgraded).deleted).toEqual([]);
    expect(
      live([{ kind: "days", hours: 30 * 24 }, { kind: "run" }], upgraded).deleted,
    ).toHaveLength(1);
  });

  it("is over for the purge exactly when it is for the person, on a clock that is right", () => {
    fc.assert(
      fc.property(
        time,
        time,
        time,
        fc.integer({ min: 0, max: GAP_MAX_MS }),
        (trashedAt, from, lived, since) => {
          const state = { notedAt: START, lived, from, run: null, wanted: false };
          const clock = trashClockOf(state, {});
          const due = agedBy(clock, livedBy(state, START + since));

          expect(due !== null && trashedAt <= due).toBe(goesAt(clock, trashedAt) <= START + since);
        },
      ),
    );
  });

  it("is said by the server's clock, and moves back by the time the server was off", () => {
    const state = startedAt(START);
    expect(TRASH_MS).toBe(2_592_000_000);
    expect(goesFrom(state)).toBe(START + TRASH_MS);
    expect(goesFrom(hourly(state, START + HOUR_MS))).toBe(START + TRASH_MS);
    expect(goesFrom(hourly(state, START + 9 * DAY_MS))).toBe(START + 9 * DAY_MS + TRASH_MS);
    expect(goesAt(trashClockOf(state, { trashFrom: START + 5 }), START)).toBe(START + 5 + TRASH_MS);
    expect(goesAt(trashClockOf(state, { trashFrom: START - 5 }), START - 9)).toBe(START + TRASH_MS);
  });

  it("starts anew with a restore, also for what the backup has a later time for than its clock", () => {
    const state = startedAt(START);
    const emptiedAt = livedBy(state, START + GAP_MAX_MS);

    expect(emptiedAt).toBeGreaterThan(state.lived);

    for (const now of [START, START + 400 * DAY_MS]) {
      const restored = trashClockOf(restoredAt(state, now), { emptiedAt });

      expect(goesAt(restored, emptiedAt)).toBe(now + TRASH_MS);
    }
  });

  it("starts anew with a restore only once: its clock is ahead of any the server had before", () => {
    const { state } = live([{ kind: "days", hours: 60 * 24 }]);
    const restored = restoredAt(startedAt(START), START + 60 * DAY_MS);

    expect(restored.lived).toBeGreaterThan(state.lived);
    expect(restoredAt(restored, restored.notedAt).lived).toBeGreaterThan(restored.lived);
  });

  it("starts anew where the note that is to come is not known, and goes on where it is", () => {
    const now = START + DAY_MS;
    const state = { ...startedAt(START), from: 0, run: "run", wanted: true };

    expect(continued(null, false, now)).toEqual(startedAt(now));
    expect(continued(state, true, now)).toBe(state);
    expect(continued(state, false, now)).toEqual(restoredAt(state, now));
    expect(restoredAt(state, now)).toMatchObject({ run: null, wanted: false });
  });

  it("starts anew at a note that knows a later time than its clock says", () => {
    const lived = START + 90 * DAY_MS;
    const anewAt = noted(startedAt(START), { lived, now: START + HOUR_MS, run: "run" });

    expect(anewAt).toMatchObject({ from: anewAt.lived, run: null });
    expect(anewAt.lived).toBeGreaterThan(lived);
  });

  it("is cut short by no batch of a run that ended, or that an outage stops", () => {
    const state = { ...startedAt(START), run: "run" };
    const outage = START + GAP_MAX_MS + 1;

    expect(goesOn(state, "run", START + GAP_MAX_MS)).toBe(true);
    expect(goesOn(state, "run", outage)).toBe(false);
    expect(goesOn(caughtUp(state, outage), "run", outage)).toBe(false);
    expect(goesOn(hourly(state, outage), "run", outage)).toBe(false);
    expect(goesOn(hourly(state, START + HOUR_MS), "run", START + HOUR_MS)).toBe(true);
    expect(goesOn({ ...state, run: "next" }, "run", START)).toBe(false);

    // What an owner empties goes on after an outage.
    expect(goesOn(state, null, outage)).toBe(true);
  });

  it("is over for what its owner emptied, unless a backup is restored after it", () => {
    fc.assert(
      fc.property(time, time, (emptiedAt, now) => {
        const state = { ...startedAt(START), lived: START + 200 * DAY_MS, from: 0 };
        const trashedAt = trashTime({ emptiedAt }, now);
        const clock = trashClockOf(state, { emptiedAt });
        const restored = trashClockOf(restoredAt(state, START), { emptiedAt });

        expect(trashedAt).toBeGreaterThan(emptiedAt);
        expect(goesAt(clock, trashedAt)).toBe(trashedAt + TRASH_MS - 200 * DAY_MS);
        expect(goesAt(clock, emptiedAt)).toBe(state.notedAt);
        expect(goesAt(restored, emptiedAt)).toBe(START + TRASH_MS);
      }),
    );
  });
});
