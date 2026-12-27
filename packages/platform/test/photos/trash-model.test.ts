import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  GAP_MAX_MS,
  NOTE_MS,
  RUN_WAIT_MS,
  TRASH_MS,
  agedBy,
  askedRun,
  caughtUp,
  continued,
  goesOn,
  livedBy,
  noted,
  startedAt,
  startedRun,
  trashClockOf,
} from "../../convex/photos/trashClock";
import type { TrashState } from "../../convex/photos/trashClock";

/**
 * A server in model time over the trash's own rules: its hourly notes as Convex schedules them, the
 * daily cron, times it is off, backups, and imports. An import replaces the tables and keeps the
 * calls, and `changed` is what `photos/write.ts` does with both. A run deletes all that is due once
 * its batches start, so no later rescue hides a wrong one.
 */

const MINUTE_MS = 60 * 1000;

const HOUR_MS = 60 * MINUTE_MS;

const DAY_MS = 24 * HOUR_MS;

/** How long after it is due a call runs. */
const LAG_MS = 250;

/** Midnight of 1 January 2026, in UTC. */
const START = 1_767_225_600_000;

/** Where a photo in the trash truly stands, whatever the database says. */
interface Trashed {
  readonly name: number;
  readonly trashedAt: number;
  /** How long the server had been up when its present time in the trash began. */
  readonly since: number;
  /** Time since then that the clock may count though the server was off. */
  readonly unseen: number;
  /** Brought back by an import that nothing told the trash of, after someone took it out. */
  readonly back: Import | null;
}

interface Import {
  /** Notes made after the backup and before the import. */
  readonly missed: number;
  /** How long the server was up between the two. */
  readonly age: number;
  /** Whether the end of a restore follows, as it does for all but one by hand or cut off. */
  readonly isRestore: boolean;
}

/** A photo after time that the clock may count though the server was off. */
const withUnseen =
  (ms: number) =>
  (photo: Trashed): Trashed => ({ ...photo, unseen: photo.unseen + ms });

/** A photo that has its 30 days from when the server had been up for `since`. */
const anewFrom =
  (since: number, back: Import | null = null) =>
  (photo: Trashed): Trashed => ({ ...photo, since, unseen: 0, back });

interface Deleted {
  readonly photo: Trashed;
  /** How long the server had been up, and what its clock said. */
  readonly up: number;
  readonly clock: number;
}

interface Tables {
  readonly state: TrashState;
  /** The note that is to come. */
  readonly note: number;
  readonly photos: ReadonlyArray<Trashed>;
}

interface Calls {
  /** The hourly notes to come, with what the clock said as each was scheduled. */
  readonly notes: ReadonlyArray<{
    readonly id: number;
    readonly at: number;
    readonly lived: number;
  }>;
  /** The runs that are to start their batches. */
  readonly runs: ReadonlyArray<{ readonly run: string; readonly at: number }>;
  readonly sweepAt: number;
}

/** A copy of the disk, which has the calls of its time, as well as the tables. */
interface Copy extends Tables, Calls {
  readonly clock: number;
}

interface Backup extends Tables {
  readonly up: number;
  readonly noted: number;
}

interface World extends Copy, Backup {
  readonly names: number;
  readonly backups: ReadonlyArray<Backup>;
  readonly copy: Copy | null;
  readonly deleted: ReadonlyArray<Deleted>;
  readonly started: number;
  /** How many calls were scheduled, which numbers the next. */
  readonly calls: number;
  /** How often the time of all that is in the trash started anew. */
  readonly anews: number;
  /** The longest that a photo was in the trash after its 30 days there (`lateness`). */
  readonly late: number;
}

type PlainStep = "trash" | "takeOut" | "backUp" | "copy" | "putBack" | "loseNotes";

type Step =
  /** `order` says what comes first of all that is due at once, as when the server starts. */
  | { readonly kind: "on"; readonly ms: number; readonly order: number }
  /** Off, and on again. An import that was cut off may end as the server starts. */
  | {
      readonly kind: "off";
      readonly ms: number;
      readonly order: number;
      readonly importing: boolean;
    }
  /** The end of the restore follows `ends` later, or never for one by hand or cut off. */
  | { readonly kind: "import"; readonly ends: number | null }
  | { readonly kind: PlainStep };

const anew: World = {
  state: startedAt(START),
  note: 0,
  photos: [],
  notes: [{ id: 0, at: START + NOTE_MS + LAG_MS, lived: START }],
  runs: [],
  sweepAt: START + 4 * HOUR_MS,
  clock: START,
  up: 0,
  noted: 0,
  names: 0,
  backups: [],
  copy: null,
  deleted: [],
  started: 0,
  calls: 1,
  anews: 0,
  late: 0,
};

/** Whether the note that the database names is still to come, or is the one that runs. */
const isLatest = ({ notes, note }: World): boolean => notes.some(({ id }) => id === note);

/** The world with the trash's clock changed, as `changeTrashState` does it. */
const changed = (
  world: World,
  change: (state: TrashState) => TrashState,
  isNoted = false,
): World => {
  const goes = isLatest(world);
  const state = change(continued(world.state, goes, world.clock));
  const next = { ...world, state, anews: world.anews + (state.from === world.state.from ? 0 : 1) };

  if (goes && !isNoted) return next;

  const note = { id: world.calls, at: world.clock + NOTE_MS + LAG_MS, lived: state.lived };

  return { ...next, calls: world.calls + 1, note: note.id, notes: [...world.notes, note] };
};

/** The longest that a photo is there after its 30 days, on a clock that never started anew. */
const lateness = ({ state, photos }: World): number =>
  Math.max(0, ...photos.map(({ trashedAt }) => state.lived - trashedAt - TRASH_MS));

const runOf = (world: World, run: string): World => {
  if (!isLatest(world) || !goesOn(world.state, run, world.clock)) return world;

  const due = agedBy(trashClockOf(world.state, {}), livedBy(world.state, world.clock));
  const gone = world.photos.filter(({ trashedAt }) => due !== null && trashedAt <= due);

  return {
    ...world,
    state: startedRun(world.state),
    started: world.started + 1,
    photos: world.photos.filter((photo) => !gone.includes(photo)),
    deleted: [
      ...world.deleted,
      ...gone.map((photo) => ({ photo, up: world.up, clock: world.clock })),
    ],
  };
};

const noteOf = (world: World, lived: number): World => {
  if (isLatest(world) && world.state.lived > lived) return world;

  const run = `run-${world.noted}`;

  const after = changed(
    { ...world, noted: world.noted + 1 },
    (state) => noted(state, { lived, now: world.clock, run }),
    true,
  );

  const late = { ...after, late: Math.max(after.late, lateness(after)) };

  if (after.state.run !== run) return late;

  return { ...late, runs: [...late.runs, { run, at: world.clock + RUN_WAIT_MS + LAG_MS }] };
};

/** Runs one of the calls that are due, the `order`th, until there are none. */
const settle = (world: World, order: number): World => {
  const isDue = ({ at }: { readonly at: number }) => at <= world.clock;
  const dueNotes = world.notes.filter(isDue);
  const dueRuns = world.runs.filter(isDue);
  const count = dueNotes.length + dueRuns.length + (world.sweepAt <= world.clock ? 1 : 0);

  if (count === 0) return world;

  const note = dueNotes[order % count];
  const run = dueRuns[(order % count) - dueNotes.length];
  const next = Math.floor(order / count);

  if (note !== undefined) {
    const ran = noteOf(world, note.lived);

    return settle({ ...ran, notes: ran.notes.filter((one) => one !== note) }, next);
  }

  if (run !== undefined) {
    const runs = world.runs.filter((one) => one !== run);

    return settle(runOf({ ...world, runs }, run.run), next);
  }

  // The cron runs once for all the days it missed.
  const missed = Math.floor((world.clock - world.sweepAt) / DAY_MS) + 1;
  const asked = { ...world, sweepAt: world.sweepAt + missed * DAY_MS };

  return settle(changed(asked, askedRun), next);
};

const on = (world: World, ms: number, order: number): World => {
  const now = settle(world, order);

  if (ms <= 0) return now;

  const next = Math.min(now.sweepAt, ...[...now.notes, ...now.runs].map(({ at }) => at));
  const passed = Math.min(ms, next - now.clock);

  return on({ ...now, clock: now.clock + passed, up: now.up + passed }, ms - passed, order);
};

/** Puts the last backup in place of the tables, as `convex import` does. */
const imported = (world: World, isRestore: boolean): World => {
  const backup = world.backups.at(-1);

  if (backup === undefined) return world;

  const live = new Map(world.photos.map((photo) => [photo.name, photo]));

  const brought = anewFrom(world.up, {
    missed: world.noted - backup.noted,
    age: world.up - backup.up,
    isRestore,
  });

  return {
    ...world,
    state: backup.state,
    note: backup.note,
    // One that was there all along has had its time. The others start theirs, also one whose time
    // started anew after the backup.
    photos: backup.photos.map((photo) => {
      const now = live.get(photo.name);

      return now?.since === photo.since ? now : brought(photo);
    }),
  };
};

/** The world after the last step of a restore, which cancels the note: all has its 30 days anew. */
const settled = (world: World): World =>
  changed(
    {
      ...world,
      photos: world.photos.map(anewFrom(world.up)),
      notes: world.notes.filter(({ id }) => id !== world.note),
    },
    (state) => state,
  );

const trashed = (before: World): World => {
  const world = changed(before, (state) => caughtUp(state, before.clock));

  const photo = {
    name: world.names,
    trashedAt: livedBy(world.state, world.clock),
    since: world.up,
    unseen: 0,
    back: null,
  };

  return { ...world, names: world.names + 1, photos: [...world.photos, photo] };
};

const plainly: Readonly<Record<PlainStep, (world: World) => World>> = {
  trash: trashed,
  takeOut: (world) => ({ ...world, photos: [] }),
  backUp: (world) => ({ ...world, backups: [...world.backups, world] }),
  copy: (world) => ({ ...world, copy: world }),
  // A note that fails schedules none after it.
  loseNotes: (world) => ({ ...world, notes: [] }),
  putBack: (world) => {
    if (world.copy === null) return world;

    const { state, note, photos, notes, runs, sweepAt, clock: madeAt } = world.copy;

    // Nobody puts back a copy that is younger than Operations says.
    const clock = Math.max(world.clock, madeAt + GAP_MAX_MS + 1);

    return { ...world, state, note, photos, notes, runs, sweepAt, clock, copy: null };
  },
};

const after = (world: World, step: Step): World => {
  if (step.kind === "on") return on(world, step.ms, step.order);

  if (step.kind === "off") {
    const photos = world.photos.map(withUnseen(Math.min(step.ms, GAP_MAX_MS)));
    const off = { ...world, clock: world.clock + step.ms, photos };

    return settle(step.importing ? imported(off, false) : off, step.order);
  }

  if (step.kind === "import") {
    const back = imported(world, step.ends !== null);

    return step.ends === null || back === world ? back : settled(on(back, step.ends, 0));
  }

  return plainly[step.kind](world);
};

const live = (steps: ReadonlyArray<Step>, from: World = anew): World => steps.reduce(after, from);

const up = (ms: number, order = 0): Step => ({ kind: "on", ms, order });

const off = (ms: number, order = 0): Step => ({ kind: "off", ms, order, importing: false });

const trash: Step = { kind: "trash" };

const takeOut: Step = { kind: "takeOut" };

const backUp: Step = { kind: "backUp" };

const importByHand: Step = { kind: "import", ends: null };

/** Up to `at`, by the server's clock. */
const upTo = (world: World, at: number): World => on(world, at - world.clock, 0);

/** When the next hourly note is due. Each comes a moment later in the hour than the one before. */
const nextNote = ({ notes }: World): number => Math.min(...notes.map(({ at }) => at));

/** A photo whose 30 days are over, on a server whose first notes come at `past` the hour. */
const overdue = (past: number): World =>
  live([
    up(4 * HOUR_MS),
    trash,
    // Off for long enough that the notes come at another time of the hour.
    up(HOUR_MS - 1),
    off(2 * HOUR_MS + past + 1),
    up(30 * DAY_MS - 3 * HOUR_MS),
  ]);

const short = fc.integer({ min: 0, max: 3 * HOUR_MS });

/** How long the end of a restore can come after its import; null for never. */
const ending: fc.Arbitrary<number | null> = fc.option(fc.integer({ min: 0, max: 4 * MINUTE_MS }));

const order = fc.nat(5039);

const onFor = (ms: fc.Arbitrary<number>): fc.Arbitrary<Step> =>
  fc.record({ kind: fc.constant("on" as const), ms, order });

const offFor = (ms: fc.Arbitrary<number>, importing: fc.Arbitrary<boolean>): fc.Arbitrary<Step> =>
  fc.record({ kind: fc.constant("off" as const), ms, order, importing });

const plain = (kind: PlainStep): fc.Arbitrary<Step> => fc.constant({ kind });

type Steps = fc.Arbitrary<ReadonlyArray<Step>>;

const one = (step: fc.Arbitrary<Step>): Steps => step.map((only) => [only]);

/** What a server goes through: on for a while and off for a while, with photos put in the trash. */
const days = [
  { weight: 5, arbitrary: one(onFor(short)) },
  { weight: 2, arbitrary: one(onFor(fc.integer({ min: HOUR_MS, max: 40 * DAY_MS }))) },
  { weight: 2, arbitrary: one(offFor(short, fc.constant(false))) },
  {
    weight: 1,
    arbitrary: one(offFor(fc.integer({ min: 0, max: 20 * DAY_MS }), fc.constant(false))),
  },
  { weight: 2, arbitrary: one(plain("trash")) },
];

/** A backup of photos that are taken out just after it, and an import of it soon. */
const rescue: Steps = fc
  .tuple(onFor(short), fc.oneof(onFor(short), offFor(short, fc.boolean())), ending)
  .map(([before, between, ends]) => [
    before,
    backUp,
    takeOut,
    between,
    { kind: "import" as const, ends },
  ]);

/** Most start when the first photo is about to go, which is where a mistake would show. */
const histories = (
  more: ReadonlyArray<{ readonly weight: number; readonly arbitrary: Steps }>,
): Steps =>
  fc
    .tuple(
      fc.integer({ min: 29 * DAY_MS, max: 32 * DAY_MS }),
      fc.array(fc.oneof(...days, ...more), { minLength: 5, maxLength: 40, size: "max" }),
    )
    .map(([ms, steps]) => [trash, up(ms)].concat(steps.flat(), up(2 * DAY_MS)));

const RUNS = 600;

/** When a server goes on on a day, and for how long, in minutes. */
type Hours = readonly [start: number, length: number];

/** A server's days from Monday on, null for one that it is off all day. */
type Week = ReadonlyArray<Hours | null>;

/** Any week with a day of an hour and ten minutes or more, many of them from shortly before 04:00. */
const anyWeek: fc.Arbitrary<Week> = fc
  .array(
    fc.option(
      fc
        .tuple(
          fc.oneof(fc.integer({ min: 150, max: 250 }), fc.integer({ min: 0, max: 1370 })),
          fc.integer({ min: 70, max: 700 }),
        )
        .map(([start, length]): Hours => [start, Math.min(length, 1440 - start)]),
    ),
    { minLength: 7, maxLength: 7 },
  )
  .filter((week) => week.some((hours) => hours !== null));

/** The `n`th week of a server, with `first` for the order of what is due as it goes on. */
const throughWeek = (before: World, week: Week, n: number, first: number): World =>
  week.reduce<World>((world, hours, day) => {
    if (hours === null) return world;

    const [start, length] = hours;
    const goesOnAt = START + (n * 7 + day) * DAY_MS + start * MINUTE_MS;

    return live([off(goesOnAt - world.clock, first), up(length * MINUTE_MS, first)], world);
  }, before);

/** More weeks than any server needs whose clock goes on by an hour a week. */
const WEEKS_MAX = 1000;

/** A server that puts a photo in the trash after a week, and has 33 days more on its clock. */
const weeks = (week: Week, first: number): World => {
  const go = (world: World, n: number, until: number): World => {
    if (world.state.lived >= until) return world;

    if (n > WEEKS_MAX) throw new Error(`The clock stands still in ${JSON.stringify(week)}`);

    return go(throughWeek(world, week, n, first), n + 1, until);
  };

  const world = live([trash], throughWeek(anew, week, 0, first));

  return go(world, 1, world.state.lived + TRASH_MS + 3 * DAY_MS);
};

/** Whether a photo went before it had been in the trash for 30 days. */
const isEarly = ({ photo: { since, unseen }, up: upThen }: Deleted): boolean =>
  upThen - since + unseen < TRASH_MS;

describe("a server's trash", { timeout: 60_000 }, () => {
  it("never goes early, but for a backup newer than the last note that is imported by hand", () => {
    let deleted = 0;
    let broughtBack = 0;

    fc.assert(
      fc.property(
        histories([
          { weight: 4, arbitrary: rescue },
          { weight: 1, arbitrary: one(plain("takeOut")) },
          { weight: 1, arbitrary: one(plain("backUp")) },
          { weight: 1, arbitrary: one(plain("loseNotes")) },
          { weight: 1, arbitrary: one(offFor(short, fc.constant(true))) },
          {
            weight: 2,
            arbitrary: one(fc.record({ kind: fc.constant("import" as const), ends: ending })),
          },
        ]),
        (steps) => {
          const world = live(steps);
          const early = world.deleted.filter(isEarly);

          deleted += world.deleted.length;
          broughtBack += world.deleted.filter(({ photo: { back } }) => back !== null).length;
          expect(
            early.filter(
              ({ photo: { back } }) => back === null || back.isRestore || back.missed > 0,
            ),
          ).toEqual([]);
          // An hourly note is never more than an hour of the server being up away.
          expect(early.filter(({ photo: { back } }) => (back?.age ?? 0) > NOTE_MS)).toEqual([]);
        },
      ),
      { numRuns: RUNS },
    );
    expect(deleted).toBeGreaterThan(100);
    // So the histories do bring back photos that a run deletes, most of them after 30 more days.
    expect(broughtBack).toBeGreaterThan(0);
  });

  it("goes within two days of its clock, once its 30 days are over, which never start anew", () => {
    let deleted = 0;

    fc.assert(
      fc.property(histories([]), (steps) => {
        const world = live(steps);

        deleted += world.deleted.length;
        expect(world.anews).toBe(0);
        // A day to when the run is next asked for, then a note or a few if the server goes off.
        expect(world.late).toBeLessThanOrEqual(2 * DAY_MS);
      }),
      { numRuns: RUNS },
    );
    expect(deleted).toBeGreaterThan(100);
  });

  it("is safe for an hour from the start of a copy of the disk over an hour and a half old", () => {
    let putBack = 0;

    fc.assert(
      fc.property(
        histories([{ weight: 2, arbitrary: one(plain("copy")) }]),
        fc.integer({ min: 0, max: 10 * DAY_MS }),
        order,
        fc.boolean(),
        (steps, ms, first, isTrashedFirst) => {
          // A first copy, of an empty trash, for the histories that make none.
          const world = live([{ kind: "copy" }, ...steps, off(ms), { kind: "putBack" }]);

          if (world.photos.length > 0) putBack += 1;

          // Someone may put a photo in the trash before anything else runs.
          const waking = isTrashedFirst ? live([trash], world) : world;
          const started = live([up(HOUR_MS, first)], waking);

          expect(started.deleted).toEqual(world.deleted);
        },
      ),
      { numRuns: RUNS },
    );
    expect(putBack).toBeGreaterThan(100);
  });

  it("is as safe from a copy that was made while the day's run was due", () => {
    const world = overdue(5 * MINUTE_MS);
    const midnight = world.clock - ((world.clock - START) % DAY_MS) + DAY_MS;
    const asked = upTo(world, midnight + 4 * HOUR_MS + 2 * MINUTE_MS);
    const copied = live([{ kind: "copy" }, takeOut, { kind: "putBack" }], asked);

    expect(copied.state.wanted).toBe(true);
    expect(copied.photos).toHaveLength(1);

    for (const first of [0, 1]) {
      expect(live([up(64 * MINUTE_MS, first)], copied).deleted).toEqual([]);
      expect(live([up(66 * MINUTE_MS, first)], copied).deleted).toHaveLength(1);
    }
  });

  it("keeps a photo rescued after a backup that is imported while the day's run is due", () => {
    const world = overdue(5 * MINUTE_MS);
    const midnight = world.clock - ((world.clock - START) % DAY_MS) + DAY_MS;
    const asked = live([backUp, takeOut], upTo(world, midnight + 4 * HOUR_MS + 2 * MINUTE_MS));

    expect(asked.state.wanted).toBe(true);
    expect(asked.backups.at(-1)?.photos).toHaveLength(1);

    const back = live([importByHand], upTo(asked, midnight + 5 * HOUR_MS + 25 * MINUTE_MS));

    expect(back.photos).toHaveLength(1);
    expect(live([up(29 * DAY_MS)], back)).toMatchObject({ deleted: [] });
    expect(live([up(32 * DAY_MS)], back).deleted).toHaveLength(1);
  });

  it("keeps it too when two notes come minutes apart, as the server starts late in the hour", () => {
    const asleep = live([off(30 * MINUTE_MS)], overdue(0));
    const waking = live([up(0), trash, takeOut, backUp], asleep);

    fc.assert(
      fc.property(fc.integer({ min: 0, max: 90 }), fc.integer({ min: 0, max: 90 }), (a, b) => {
        const steps = [up(a * MINUTE_MS), importByHand, up(b * MINUTE_MS), up(5 * DAY_MS)];
        const { deleted } = live(steps, waking);

        expect(deleted.filter(({ photo: { back } }) => (back?.missed ?? 0) > 0)).toEqual([]);
      }),
    );
  });

  it("keeps it when a note comes between the import of a restore and the restore's end", () => {
    const world = overdue(5 * MINUTE_MS);
    const midnight = world.clock - ((world.clock - START) % DAY_MS) + DAY_MS;
    const asked = upTo(world, midnight + 4 * HOUR_MS);
    const restoring = live([backUp, takeOut], upTo(asked, nextNote(asked) - MINUTE_MS));

    const {
      deleted,
      state,
      noted: notes,
    } = live([{ kind: "import", ends: 4 * MINUTE_MS }], restoring);

    expect(restoring.state.wanted).toBe(true);
    expect(notes).toBe(restoring.noted + 1);
    expect(deleted).toEqual([]);
    expect(state).toMatchObject({ from: state.lived, run: null, wanted: false });
    expect(
      live([{ kind: "import", ends: 4 * MINUTE_MS }, up(29 * DAY_MS)], restoring),
    ).toMatchObject({ deleted: [] });
  });

  it("starts a photo's 30 days anew when the note that would have told of an import is lost", () => {
    const world = live([backUp, takeOut, up(2 * HOUR_MS)], overdue(5 * MINUTE_MS));
    const back = live([{ kind: "loseNotes" }, importByHand], world);

    expect(back.photos).toHaveLength(1);
    expect(live([up(30 * DAY_MS)], back)).toMatchObject({ deleted: [] });
    expect(live([up(34 * DAY_MS)], back).deleted).toHaveLength(1);
  });

  it("misses an import only when it comes within the hour of the note before its backup", () => {
    const world = overdue(5 * MINUTE_MS);
    const midnight = world.clock - ((world.clock - START) % DAY_MS) + DAY_MS;
    const night = upTo(world, midnight + 2 * HOUR_MS);
    const backedUp = live([backUp, takeOut], upTo(night, nextNote(night) + MINUTE_MS));

    /** Whether the photo goes in the days after an import `minutes` after that backup. */
    const isLost = (minutes: number): boolean =>
      live([up(minutes * MINUTE_MS), importByHand, up(5 * DAY_MS)], backedUp).deleted.length > 0;

    const lost = Array.from({ length: 24 * 60 }, (_, minutes) => minutes).filter(isLost);

    // The next note is a moment more than 59 minutes after the backup.
    expect(lost).toEqual(Array.from({ length: 60 }, (_, minutes) => minutes));
  });

  it("deletes nothing of a backup that lands only after the last step of its restore", () => {
    const world = live([backUp, takeOut], overdue(5 * MINUTE_MS));
    const landed = live([importByHand], settled(world));

    expect(landed.photos).toHaveLength(1);
    expect(isLatest(landed)).toBe(false);
    expect(live([up(29 * DAY_MS)], landed)).toMatchObject({ deleted: [] });
    expect(live([up(32 * DAY_MS)], landed).deleted).toHaveLength(1);
  });

  it("starts a photo's 30 days anew where the note that is to come is of an earlier clock", () => {
    // An older backup is restored, and a newer one, whose note is still to come, by hand after it.
    const older = live([backUp, up(2 * HOUR_MS)], overdue(5 * MINUTE_MS));
    const newer = live([backUp, takeOut], older);
    const back = live([{ kind: "import", ends: 0 }], { ...newer, backups: older.backups });
    const again = live([importByHand], { ...back, backups: newer.backups });

    expect(again.photos).toHaveLength(1);
    expect(isLatest(again)).toBe(true);
    expect(live([up(29 * DAY_MS)], again)).toMatchObject({ deleted: [] });
    expect(live([up(32 * DAY_MS)], again).deleted).toHaveLength(1);
  });

  it("goes on a server that is on for an hour and ten minutes a day, whenever that is", () => {
    for (const start of Array.from({ length: 45 }, (_, n) => n * 30)) {
      for (const first of [0, 1]) {
        const { deleted, anews } = weeks(
          Array.from({ length: 7 }, () => [start, 70]),
          first,
        );

        expect(anews).toBe(0);
        // An hour counts each day.
        expect(deleted).toHaveLength(1);
      }
    }
  });

  it("goes on a server that is on at other times on some days, whatever runs first as it starts", () => {
    const shift: Hours = [360, 480];
    const early: Hours = [210, 480];
    const night: Hours = [30, 240];

    const known: ReadonlyArray<Week> = [
      // On at 03:30 after a weekend, so 04:00 comes before the hour's note.
      [early, early, early, early, early, null, null],
      [early, night, shift, shift, shift, null, null],
      [night, shift, shift, shift, shift, null, null],
      [null, null, null, null, null, [0, 1440], [0, 1440]],
      [[30, 240], shift, [30, 240], shift, [30, 240], shift, [30, 240]],
      [null, null, null, [180, 130], null, null, null],
    ];

    for (const week of known) {
      for (const first of [0, 1]) {
        const { deleted, anews } = weeks(week, first);

        expect(anews).toBe(0);
        expect(deleted).toHaveLength(1);
      }
    }
  });

  it("goes on a server with any week, and its 30 days start only once", () => {
    fc.assert(
      fc.property(anyWeek, order, (week, first) => {
        const { deleted, anews } = weeks(week, first);

        expect(anews).toBe(0);
        expect(deleted).toHaveLength(1);
      }),
      { numRuns: 200 },
    );
  });

  it("goes on a server that goes off each day before the run's first batch, and is on again", () => {
    // The day's run is asked for at 04:00, begins at 04:02, and would start its batches at 04:07.
    const day: ReadonlyArray<Step> = [
      up(63 * MINUTE_MS),
      off(6 * HOUR_MS),
      up(70 * MINUTE_MS),
      off(DAY_MS - 6 * HOUR_MS - 133 * MINUTE_MS),
    ];

    const daily = (count: number) => Array.from({ length: count }, () => day).flat();
    const first = live([off(182 * MINUTE_MS), ...daily(3), trash], anew);
    const { deleted } = live(daily(400), first);

    expect(deleted).toHaveLength(1);
  });
});
