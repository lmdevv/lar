import type { FunctionArgs } from "convex/server";
import { Option, Schema } from "effect";
import { afterAll, beforeAll, expect } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { deleteByHand, patchByHand, runFunction } from "../admin";
import type { Session } from "../probe";
import { newestScheduledRuns } from "../rows";
import { unique } from "../sign-in";
import type { CoreStack } from "../stack-env";

/** Trash of any age, and what empties it: the daily run as the cron starts it, or batch by batch. */

/** A day in milliseconds. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** Photos one command moves. */
const COMMAND_MAX = 200;

/** Puts photos in the trash as their owner, 200 a call. */
export const trash = async (who: Session, photoIds: ReadonlyArray<Id<"photos">>): Promise<void> => {
  await inOrder(
    Array.from({ length: Math.ceil(photoIds.length / COMMAND_MAX) }, (_, n) =>
      photoIds.slice(n * COMMAND_MAX, (n + 1) * COMMAND_MAX),
    ),
    async (batch) => who.signedIn.client.mutation(api.photos.assets.trash, { photoIds: batch }),
  );
};

/** Puts photos in the trash as their owner did `days` ago, by the trash's clock. */
export const trashDaysAgo = async (
  core: CoreStack,
  who: Session,
  photoIds: ReadonlyArray<Id<"photos">>,
  days: number,
): Promise<void> => {
  await trash(who, photoIds);
  await patchByHand(core, "photos", photoIds, {
    trashedAt: (await clockNow(core)).lived - days * DAY_MS,
  });
};

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered this one through `v.id("photoTrash")`, which checks it again when it is sent.
const isTrashId = (value: unknown): value is Id<"photoTrash"> => Schema.is(Schema.String)(value);

// SAFETY: as `isTrashId`, for the ids of scheduled calls.
const isCallId = (value: unknown): value is Id<"_scheduled_functions"> =>
  Schema.is(Schema.String)(value);

/** The trash's clock as it is stored; null before there is one. */
const trashState = (core: CoreStack) =>
  runFunction(
    core,
    internal.photos.probe.trashState,
    {},
    Schema.NullOr(
      Schema.Struct({
        id: Schema.declare(isTrashId),
        notedAt: Schema.Finite,
        lived: Schema.Finite,
        from: Schema.Finite,
        run: Schema.NullOr(Schema.String),
        wanted: Schema.Boolean,
        note: Schema.declare(isCallId),
      }),
    ),
  );

/** The trash's clock as it is stored, once there is one. */
export const clockNow = async (core: CoreStack) => {
  const state = await trashState(core);

  if (state === null) throw new Error("The trash has no clock yet");

  return state;
};

type ClockFields = Omit<Doc<"photoTrash">, "_id" | "_creationTime">;

/** Sets the trash's clock by hand. */
export const setClock = async (core: CoreStack, fields: Partial<ClockFields>): Promise<void> =>
  patchByHand(core, "photoTrash", [(await clockNow(core)).id], fields);

/** Has the clock name an hourly note that comes `ms` from now and carries `lived`; answers it. */
const nameNote = (
  core: CoreStack,
  args: { readonly lived: number; readonly ms: number },
): Promise<Id<"_scheduled_functions">> =>
  runFunction(core, internal.photos.probe.nameNote, args, Schema.declare(isCallId));

/** Has the hourly note that the clock names come now, as Convex runs it, and answers which it was. */
export const letNoteCome = async (core: CoreStack): Promise<Id<"_scheduled_functions">> => {
  const { lived } = await clockNow(core);
  const note = await nameNote(core, { lived, ms: 0 });

  await expect
    .poll(async () => (await clockNow(core)).note, { timeout: 30_000, interval: 100 })
    .not.toBe(note);

  return note;
};

/**
 * Gives a suite the trash's clock for itself, and starts it anew after. Every vault of the stack
 * goes by the one clock, so photos that other suites left in a trash would be long in it if the
 * clock stayed ahead.
 */
export const ownsClock = (core: CoreStack | undefined): void => {
  beforeAll(async () => {
    if (core === undefined) return;

    // A new stack has no clock until something asks for it.
    await askForRun(core);
    // The stack's own note finds the clock ahead of what it said, and does nothing.
    await setClock(core, { wanted: false, lived: (await clockNow(core)).lived + 1 });
    await nameNote(core, { lived: 0, ms: DAY_MS });
  });

  afterAll(async () => {
    if (core !== undefined) await deleteByHand(core, "photoTrash", [(await clockNow(core)).id]);
  });
};

/** Has time of any age count, though the stack's clock is new, or a backup was restored. */
export const countAll = (core: CoreStack): Promise<void> => setClock(core, { from: 0 });

/** What the clock said as each hourly note to come was scheduled, and its wait, the newest first. */
export const notesDue = (core: CoreStack) =>
  runFunction(
    core,
    internal.photos.probe.trashNotes,
    {},
    Schema.Array(Schema.Struct({ lived: Schema.Finite, minutes: Schema.Finite })),
  );

/** Notes that the server is up, as the call does that was scheduled when the clock said `lived`. */
export const noteTime = (core: CoreStack, lived: number): Promise<null> =>
  runFunction(core, internal.photos.trash.noteTime, { lived }, Schema.Null);

/** Asks for the day's run, as the daily cron does. */
export const askForRun = (core: CoreStack): Promise<null> =>
  runFunction(core, internal.photos.trash.sweep, {}, Schema.Null);

/** When a photo trashed at `trashedAt` goes, by the server's clock, with nothing else to count from. */
export const goesFor = async (core: CoreStack, trashedAt: number): Promise<number> => {
  const { notedAt, lived } = await clockNow(core);

  return notedAt - lived + trashedAt + 30 * DAY_MS;
};

/** Begins a run that starts no batches, which ends the one before it, and answers its name. */
export const startRun = async (core: CoreStack): Promise<string> => {
  const run = `run-${unique()}`;

  await setClock(core, { run });

  return run;
};

/** Starts the batches of a run in every vault, as the note does that begins one. */
export const letRun = (core: CoreStack, run: string): Promise<null> =>
  runFunction(core, internal.photos.trash.vaults, { run, cursor: null }, Schema.Null);

// SAFETY: as `isTrashId`, for `photoVaults` ids.
const isVaultId = (value: unknown): value is Id<"photoVaults"> => Schema.is(Schema.String)(value);

/** The vaults of a person, in the order a run starts them, with when each was last emptied. */
export const vaultsOf = (core: CoreStack, { userId }: Pick<Session, "userId">) =>
  runFunction(
    core,
    internal.photos.probe.vaultsOf,
    { ownerId: userId },
    Schema.Array(
      Schema.Struct({
        id: Schema.declare(isVaultId),
        emptiedAt: Schema.NullOr(Schema.Finite),
      }),
    ),
  );

/** When a photo was put in the trash, by the trash's clock. */
export const trashedAt = (core: CoreStack, photoId: Id<"photos">): Promise<number> =>
  runFunction(core, internal.photos.probe.trashedAt, { photoId }, Schema.Finite);

type TrashStep = FunctionArgs<typeof internal.photos.probe.trashBatch>;

/** The first batch of a vault for a run, or for its owner with `run` null. */
export const firstBatch = (vaultId: Id<"photoVaults">, run: string | null): TrashStep => ({
  vaultId,
  run,
  through: null,
  after: null,
});

/** Runs one batch, which schedules nothing, and answers the next; null after the last. */
export const batch = (core: CoreStack, step: TrashStep) =>
  runFunction(
    core,
    internal.photos.probe.trashBatch,
    step,
    Schema.NullOr(
      Schema.Struct({
        vaultId: Schema.declare(isVaultId),
        run: Schema.NullOr(Schema.String),
        through: Schema.NullOr(Schema.Finite),
        after: Schema.NullOr(Schema.Finite),
      }),
    ),
  );

/** Runs batches from `step` to the last, and answers how many there were. */
export const batches = async (core: CoreStack, step: TrashStep): Promise<number> => {
  const next = await batch(core, step);

  return next === null ? 1 : 1 + (await batches(core, next));
};

const Scheduled = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    args: Schema.Tuple([Schema.Struct({ run: Schema.optional(Schema.NullOr(Schema.String)) })]),
    _creationTime: Schema.Finite,
    scheduledTime: Schema.Finite,
  }),
);

/** The calls scheduled for a run, by name, with the whole minutes each was to wait. */
export const scheduledFor = (run: string) =>
  newestScheduledRuns(500).flatMap((line) => {
    const read = Schema.decodeOption(Scheduled)(line);

    if (Option.isNone(read) || read.value.args[0].run !== run) return [];

    const { name, scheduledTime, _creationTime } = read.value;

    // A call for right away is stored a moment after its time, and a test tells -0 from 0.
    return [{ name, minutes: Math.round((scheduledTime - _creationTime) / 60_000) + 0 }];
  });
