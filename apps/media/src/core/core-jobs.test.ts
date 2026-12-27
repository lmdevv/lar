import { NodeServices } from "@effect/platform-node";
import { JobId, LibraryId, PersonId } from "@lar-media/contracts/ids";
import { ContentDomain, serverFunctions } from "@lar-media/contracts/server-functions";
import type { CoreJobPayload, Lease } from "@lar-media/contracts/server-functions";
import { EpochMillis } from "@lar-media/contracts/units";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Layer, Ref, Schedule, Stream, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";

import { ScanActivity } from "../library/scan-activity.ts";
import { JobFailed } from "./core-jobs.ts";
import { makeFakeCore, reply, stream } from "../testing/fake-core.ts";
import * as CoreJobs from "./core-jobs.ts";

const lease = (n: number): Lease => ({ jobId: JobId.make(`job${String(n)}`), attempt: 1 });

const work = { mode: "reported", done: 0, total: null } as const;

type Finish = typeof serverFunctions.jobsFinish.args.Type;

type Claim = typeof serverFunctions.jobsClaim.result.Type;

interface Queued {
  readonly payload: CoreJobPayload;
  readonly n: number;
}

/**
 * A core with a queue of jobs to claim, the domains that have libraries, and the finishes it
 * recorded. Each claim takes the oldest queued job of the asked kinds.
 */
const setUp = (
  queued: ReadonlyArray<CoreJobPayload>,
  withLibraries: ReadonlyArray<ContentDomain>,
) =>
  Effect.gen(function* () {
    const queue = yield* Ref.make<ReadonlyArray<Queued>>(
      queued.map((payload, index) => ({ payload, n: index })),
    );

    const finished = yield* Ref.make<ReadonlyArray<Finish>>([]);
    const domains = yield* SubscriptionRef.make(withLibraries);

    const fake = yield* makeFakeCore([
      reply(serverFunctions.jobsClaim, ({ kinds }) =>
        Ref.modify(queue, (jobs): readonly [Claim, ReadonlyArray<Queued>] => {
          const next = jobs.find((job) => kinds.includes(job.payload.kind));

          return next === undefined
            ? [{ outcome: "idle" as const }, jobs]
            : [
                {
                  outcome: "claimed" as const,
                  lease: lease(next.n),
                  leaseExpiresAt: EpochMillis.make(60_000),
                  payload: next.payload,
                  work,
                },
                jobs.filter((job) => job !== next),
              ];
        }),
      ),
      reply(serverFunctions.jobsReport, () =>
        Effect.succeed({
          outcome: "held" as const,
          leaseExpiresAt: EpochMillis.make(60_000),
          work,
        }),
      ),
      reply(serverFunctions.jobsFinish, (args) =>
        Ref.update(finished, (seen) => [...seen, args]).pipe(
          Effect.as({ outcome: "settled" as const, status: "succeeded" as const }),
        ),
      ),
      stream(serverFunctions.scanDomains, () =>
        SubscriptionRef.changes(domains).pipe(
          Stream.map((held) =>
            ContentDomain.literals.map((kind) => ({ kind, hasLibraries: held.includes(kind) })),
          ),
        ),
      ),
      stream(serverFunctions.jobsWaiting, ({ kinds }) =>
        Stream.make(kinds.map((kind) => ({ kind, free: 2, ready: true }))).pipe(
          Stream.concat(Stream.never),
        ),
      ),
    ]);

    return { fake, finished, domains };
  });

const scan = (n: number): CoreJobPayload => ({
  kind: "music.scan",
  libraryId: LibraryId.make(`music${String(n)}`),
});

const person = (personId: string): CoreJobPayload => ({
  kind: "movies.person",
  personId: PersonId.make(personId),
  revision: 1,
});

/** Lets forked work run: a few clock steps, each of which runs whatever became ready. */
const settle = Effect.forEach([1, 2, 3, 4, 5], () => TestClock.adjust("200 millis"), {
  discard: true,
});

const caps: CoreJobs.PoolCaps = {
  movies: 1,
  "movies.background": 1,
  "movies.import": 1,
  music: 1,
  "music.background": 1,
  "music.artwork": 1,
  photos: 1,
  "photos.background": 1,
  server: 1,
};

describe("CoreJobs", () => {
  it.effect("releases a stalled scan even when it keeps reporting the same progress", () =>
    Effect.gen(function* () {
      const { fake, finished } = yield* setUp([scan(1)], ["music"]);
      const started = yield* Deferred.make<void>();

      const handler = CoreJobs.handler({
        kind: "music.scan",
        run: (_job, report) =>
          report({ done: 0, total: null, message: "Walking" }).pipe(
            Effect.andThen(Deferred.succeed(started, undefined)),
            Effect.andThen(
              Effect.repeat(
                report({ done: 0, total: null, message: "Walking" }),
                Schedule.spaced("15 seconds"),
              ),
            ),
            Effect.andThen(Effect.never),
          ),
      });

      yield* Layer.build(
        CoreJobs.layer(Effect.succeed({ handlers: [handler], caps })).pipe(
          Layer.provide([fake.layer, NodeServices.layer]),
        ),
      );

      yield* settle;
      yield* Deferred.await(started);
      yield* TestClock.adjust("11 minutes");
      yield* settle;

      assert.deepStrictEqual(
        (yield* Ref.get(finished)).map(({ end }) => end),
        [{ outcome: "failed", error: "Library scan made no progress for 10 minutes", retry: true }],
      );
    }),
  );

  it.effect("holds a scan through a long walk and subsequent indexing progress", () =>
    Effect.gen(function* () {
      const { fake, finished } = yield* setUp([scan(1)], ["music"]);

      const handler = CoreJobs.handler({
        kind: "music.scan",
        run: (_job, report) =>
          Effect.gen(function* () {
            yield* Effect.sleep("9 minutes");
            const read = yield* ScanActivity;
            read();
            yield* Effect.sleep("9 minutes");
            yield* report({ done: 1, total: 2 });
            yield* Effect.sleep("9 minutes");

            return "Scanned";
          }),
      });

      yield* Layer.build(
        CoreJobs.layer(Effect.succeed({ handlers: [handler], caps })).pipe(
          Layer.provide([fake.layer, NodeServices.layer]),
        ),
      );

      yield* settle;
      yield* TestClock.adjust("28 minutes");
      yield* settle;

      assert.deepStrictEqual(
        (yield* Ref.get(finished)).map(({ end }) => end),
        [{ outcome: "succeeded", message: "Scanned" }],
      );
    }),
  );

  it.effect("runs the movies pool only while the movies domain has a library", () =>
    Effect.gen(function* () {
      const ran = yield* Ref.make<ReadonlyArray<string>>([]);

      const { fake, finished, domains } = yield* setUp(
        [person("p1"), { kind: "server.backup", trigger: "manual" }],
        [],
      );

      const record = (kind: "movies.person" | "server.backup") =>
        CoreJobs.handler({
          kind,
          run: () => Ref.update(ran, (seen) => [...seen, kind]).pipe(Effect.as(`ran ${kind}`)),
        });

      yield* Layer.build(
        CoreJobs.layer(
          Effect.succeed({ handlers: [record("movies.person"), record("server.backup")], caps }),
        ).pipe(Layer.provide([fake.layer, NodeServices.layer])),
      );

      yield* settle;
      assert.deepStrictEqual(yield* Ref.get(ran), ["server.backup"]);

      yield* SubscriptionRef.set(domains, ["movies"]);
      yield* settle;
      assert.deepStrictEqual(yield* Ref.get(ran), ["server.backup", "movies.person"]);

      const ends = (yield* Ref.get(finished)).map((args) => args.end.outcome);

      assert.deepStrictEqual(ends, ["succeeded", "succeeded"]);
    }).pipe(Effect.scoped),
  );

  it.effect("runs no more of a pool's jobs at once than its cap", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const running = yield* Ref.make(0);
      const most = yield* Ref.make(0);
      const { fake } = yield* setUp([person("p1"), person("p2"), person("p3")], ["movies"]);

      const slow = CoreJobs.handler({
        kind: "movies.person",
        run: () =>
          Effect.gen(function* () {
            const now = yield* Ref.updateAndGet(running, (count) => count + 1);

            yield* Ref.update(most, (seen) => Math.max(seen, now));
            yield* Deferred.await(release);
            yield* Ref.update(running, (count) => count - 1);

            return "done";
          }),
      });

      yield* Layer.build(
        CoreJobs.layer(Effect.succeed({ handlers: [slow], caps: { ...caps, movies: 2 } })).pipe(
          Layer.provide([fake.layer, NodeServices.layer]),
        ),
      );

      yield* settle;
      assert.strictEqual(yield* Ref.get(running), 2);

      yield* Deferred.succeed(release, undefined);
      yield* settle;
      assert.strictEqual(yield* Ref.get(most), 2);
      assert.strictEqual(yield* Ref.get(running), 0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "runs music's scans in their own pool, one at a time, beside movies' work and only with a music library",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const running = yield* Ref.make(0);
        const most = yield* Ref.make(0);
        const movies = yield* Ref.make(0);

        const { fake, domains } = yield* setUp(
          [scan(1), scan(2), scan(3), scan(4), person("p1")],
          ["movies"],
        );

        const musicScan = CoreJobs.handler({
          kind: "music.scan",
          run: () =>
            Effect.gen(function* () {
              const now = yield* Ref.updateAndGet(running, (count) => count + 1);

              yield* Ref.update(most, (seen) => Math.max(seen, now));
              yield* Deferred.await(release);
              yield* Ref.update(running, (count) => count - 1);

              return "scanned";
            }),
        });

        const moviesPerson = CoreJobs.handler({
          kind: "movies.person",
          run: () => Ref.update(movies, (count) => count + 1).pipe(Effect.as("looked up")),
        });

        yield* Layer.build(
          CoreJobs.layer(Effect.succeed({ handlers: [musicScan, moviesPerson], caps })).pipe(
            Layer.provide([fake.layer, NodeServices.layer]),
          ),
        );

        yield* settle;
        assert.strictEqual(yield* Ref.get(running), 0);
        assert.strictEqual(yield* Ref.get(movies), 1);

        yield* SubscriptionRef.set(domains, ["movies", "music"]);
        yield* settle;
        assert.strictEqual(yield* Ref.get(running), 1);

        yield* Deferred.succeed(release, undefined);
        yield* settle;
        assert.strictEqual(yield* Ref.get(most), 1);
        assert.strictEqual(yield* Ref.get(running), 0);
      }).pipe(Effect.scoped),
  );

  it.effect("records a failure with its retry, and settles nothing for a stopped job", () =>
    Effect.gen(function* () {
      const { fake, finished } = yield* setUp([person("p1"), person("p2")], ["movies"]);

      const outcomes = CoreJobs.handler({
        kind: "movies.person",
        run: (job) =>
          job.payload.personId === "p1"
            ? Effect.fail(new JobFailed({ message: "provider down", retry: true }))
            : Effect.fail(new CoreJobs.JobStopped({ outcome: "canceled" })),
      });

      yield* Layer.build(
        CoreJobs.layer(Effect.succeed({ handlers: [outcomes], caps })).pipe(
          Layer.provide([fake.layer, NodeServices.layer]),
        ),
      );

      yield* settle;

      assert.deepStrictEqual(yield* Ref.get(finished), [
        { lease: lease(0), end: { outcome: "failed", error: "provider down", retry: true } },
      ]);
    }).pipe(Effect.scoped),
  );
});
