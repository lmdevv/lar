import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { insertByHand, runFunction } from "../admin";
import { retrying } from "../core/jobs/driver";
import { runServer } from "../service";
import { unique } from "../sign-in";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";
import { claimJob, finish } from "./worker";
import type { PhotoLease } from "./worker";

const stack = coreStackFromEnvFile();

/** 1 January 2026, in UTC. */
const START = 1_767_225_600_000;

const MINUTE_MS = 60_000;

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered this one through `v.id("photoGarbage")`, which checks it again when it is sent.
const isGarbageId = (value: unknown): value is Id<"photoGarbage"> =>
  Schema.is(Schema.String)(value);

/** How long a test, and so a sweep in it, may take. */
const SWEEP_MS = 120_000;

type Unused = ReadonlyArray<string>;

/** Goes through the files to delete as the server does, a page at a time, but for those it cannot. */
const sweep = async (
  core: CoreStack,
  lease: PhotoLease,
  fails: (path: string) => boolean,
  cursor: string | null = null,
): Promise<ReadonlyArray<Unused>> => {
  const due = await retrying(() =>
    runServer(
      core,
      api.photos.garbage.due,
      { lease, cursor },
      serverFunctions.photosGarbage.result,
    ),
  );

  if (due.outcome !== "held") throw new Error("The sweep lost its lease");

  const { unused, isDone, continueCursor } = due.value;
  const ids = unused.flatMap(({ id, path }) => (!fails(path) && isGarbageId(id) ? [id] : []));

  await retrying(() =>
    runServer(
      core,
      api.photos.garbage.removed,
      { lease, ids },
      serverFunctions.photosGarbageRemoved.result,
    ),
  );

  const page = unused.map(({ path }) => path);

  return isDone ? [page] : [page, ...(await sweep(core, lease, fails, continueCursor))];
};

const sweepNow = async (core: CoreStack, fails: (path: string) => boolean) => {
  await runFunction(core, internal.photos.leftovers.sweep, {}, Schema.Null);

  // For all of the sweep, which goes through what every suite of the stack left.
  const { lease } = await claimJob(core, "photos.sweep", () => true, SWEEP_MS);
  const pages = await sweep(core, lease, fails);

  await finish(core, lease);

  return pages;
};

describe.skipIf(stack === undefined)("the files to delete", { timeout: SWEEP_MS }, () => {
  it("are each listed once, however many wait and whenever they were left", async () => {
    if (stack === undefined) return;
    const mine = `derived/gone-${unique()}`;
    const tied = 1207;

    const waiting = [
      // More than a stretch of one time, a long one that goes on past it, and the first there can be.
      ...Array.from({ length: tied }, () => START),
      // Right below them, so it is next to where their stretch ends.
      START - 1,
      ...Array.from({ length: 700 }, (_, n) => START + n * MINUTE_MS),
      ...Array.from({ length: 30 }, (_, n) => START - n * 24 * 60 * MINUTE_MS),
      0,
    ].map((at, n) => ({ path: `${mine}-${n}`, at }));

    // As if left by a server whose clock was years ahead, so none of these is old enough.
    const fresh = { path: `${mine}-fresh`, at: START * 2 };
    const isMine = (path: string) => path.startsWith(`${mine}-`);
    const cannot = (path: string) => isMine(path) && path.endsWith("7");

    await inOrder([waiting.slice(0, 1000), [...waiting.slice(1000), fresh]], async (rows) =>
      insertByHand(stack, "photoGarbage", rows),
    );

    const pages = await sweepNow(stack, cannot);
    const listed = pages.flat().filter(isMine);

    expect(Math.max(...pages.map((page) => page.length))).toBeLessThanOrEqual(100);
    expect(listed.toSorted()).toEqual(waiting.map(({ path }) => path).toSorted());

    // The next sweep has those the server could not delete, and leaves nothing of them.
    const again = await sweepNow(stack, () => false);

    expect(again.flat().filter(isMine).toSorted()).toEqual(
      waiting.flatMap(({ path }) => (cannot(path) ? [path] : [])).toSorted(),
    );
  });
});
