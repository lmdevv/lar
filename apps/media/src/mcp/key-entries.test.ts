import { assert, describe, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Exit, Fiber, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";

import * as KeyEntries from "./key-entries.ts";

const options = {
  capacity: 2,
  group: { capacity: 3, of: () => "all" },
  idle: Duration.minutes(60),
  closing: Duration.seconds(2),
};

/** An opening that counts itself and records when what it acquired is closed. */
const counted = Effect.gen(function* () {
  const opened = yield* Ref.make(0);
  const closed = yield* Ref.make<ReadonlyArray<string>>([]);

  const open = (name: string) =>
    Effect.gen(function* () {
      yield* Ref.update(opened, (count) => count + 1);
      yield* Effect.addFinalizer(() => Ref.update(closed, (names) => [...names, name]));

      return { name };
    });

  return { opened, closed, open };
});

/**
 * An opening whose close never finishes, as an entry's does when the core never answers its
 * sign-out.
 */
const hung = (name: string) =>
  Effect.as(
    Effect.addFinalizer(() => Effect.never),
    { name },
  );

/** Uses `digest`'s entry for the length of one request. */
const request = <A, E>(
  entries: KeyEntries.KeyEntries<A, E>,
  digest: string,
  open: Effect.Effect<A, E, Scope.Scope>,
) => Effect.scoped(entries.use(digest, open));

describe("KeyEntries", () => {
  it.effect("shares one opening between requests and keeps the entry for the next", () =>
    Effect.gen(function* () {
      const entries = yield* KeyEntries.make<{ readonly name: string }, never>(options);
      const { opened, open } = yield* counted;

      const answers = yield* Effect.all(
        Array.from({ length: 5 }, () => request(entries, "a", open("a"))),
        { concurrency: "unbounded" },
      );

      yield* request(entries, "a", open("a"));

      assert.deepStrictEqual(
        answers.map((entry) => entry.name),
        ["a", "a", "a", "a", "a"],
      );
      assert.strictEqual(yield* Ref.get(opened), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps no failed opening, so the next request opens again", () =>
    Effect.gen(function* () {
      const entries = yield* KeyEntries.make<string, string>(options);
      const tries = yield* Ref.make(0);

      const open = Ref.updateAndGet(tries, (count) => count + 1).pipe(
        Effect.flatMap((count) => (count === 1 ? Effect.fail("refused") : Effect.succeed("open"))),
      );

      const first = yield* Effect.exit(request(entries, "a", open));
      const second = yield* request(entries, "a", open);

      assert.deepStrictEqual(first, Exit.fail("refused"));
      assert.strictEqual(second, "open");
      assert.strictEqual(yield* entries.groupSize("all"), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("closes the least recently used entry past its capacity", () =>
    Effect.gen(function* () {
      const entries = yield* KeyEntries.make<{ readonly name: string }, never>(options);
      const { closed, open } = yield* counted;

      yield* request(entries, "a", open("a"));
      yield* request(entries, "b", open("b"));
      yield* request(entries, "a", open("a"));
      yield* request(entries, "c", open("c"));

      assert.deepStrictEqual(yield* Ref.get(closed), ["b"]);
      assert.strictEqual(yield* entries.groupSize("all"), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("closes a group's least recently used entry past the group's capacity first", () =>
    Effect.gen(function* () {
      const entries = yield* KeyEntries.make<{ readonly name: string }, never>({
        ...options,
        capacity: 4,
        group: { capacity: 2, of: (entry) => entry.name.slice(0, 1) },
      });

      const { closed, open } = yield* counted;

      yield* request(entries, "a1", open("a1"));
      yield* request(entries, "b1", open("b1"));
      yield* request(entries, "a2", open("a2"));
      yield* request(entries, "a3", open("a3"));

      // Under the overall capacity, a third entry of group `a` closes that group's oldest.
      assert.deepStrictEqual(yield* Ref.get(closed), ["a1"]);
      assert.strictEqual(yield* entries.groupSize("a"), 2);

      yield* request(entries, "c1", open("c1"));
      yield* request(entries, "d1", open("d1"));

      // Past the overall capacity, the least recently used of all goes, whatever its group.
      assert.deepStrictEqual(yield* Ref.get(closed), ["a1", "b1"]);
      assert.strictEqual(yield* entries.groupSize("b"), 0);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "closes no entry for an opening that is running or failed, only for one that opened",
    () =>
      Effect.gen(function* () {
        const entries = yield* KeyEntries.make<{ readonly name: string }, string>(options);
        const { closed, open } = yield* counted;
        const answer = yield* Deferred.make<void, string>();

        yield* request(entries, "a", open("a"));
        yield* request(entries, "b", open("b"));

        const waiting = yield* Effect.forkChild(
          request(entries, "c", Effect.andThen(Deferred.await(answer), open("c"))),
        );

        yield* Effect.yieldNow;
        assert.deepStrictEqual(yield* Ref.get(closed), []);

        yield* Deferred.fail(answer, "refused");

        assert.deepStrictEqual(yield* Fiber.await(waiting), Exit.fail("refused"));
        assert.deepStrictEqual(yield* Ref.get(closed), []);
        assert.strictEqual(yield* entries.groupSize("all"), 2);

        yield* request(entries, "d", open("d"));

        assert.deepStrictEqual(yield* Ref.get(closed), ["a"]);
        assert.strictEqual(yield* entries.groupSize("all"), 2);
      }).pipe(Effect.scoped),
  );

  it.effect("closes an entry idle for its idle time, and never one a request holds", () =>
    Effect.gen(function* () {
      const entries = yield* KeyEntries.make<{ readonly name: string }, never>(options);
      const { closed, open } = yield* counted;
      const held = yield* Deferred.make<void>();

      yield* request(entries, "a", open("a"));

      const holding = yield* Effect.forkChild(
        Effect.scoped(Effect.andThen(entries.use("b", open("b")), Deferred.await(held))),
      );

      yield* TestClock.adjust(Duration.minutes(59));
      assert.deepStrictEqual(yield* Ref.get(closed), []);

      yield* TestClock.adjust(Duration.minutes(16));
      assert.deepStrictEqual(yield* Ref.get(closed), ["a"]);

      yield* Deferred.succeed(held, undefined);
      yield* Fiber.join(holding);
      yield* TestClock.adjust(Duration.minutes(76));
      assert.deepStrictEqual(yield* Ref.get(closed), ["a", "b"]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops an entry so the next request opens a new one, closing it once let go", () =>
    Effect.gen(function* () {
      const entries = yield* KeyEntries.make<{ readonly name: string }, never>(options);
      const { opened, closed, open } = yield* counted;
      const scope = yield* Scope.make();
      const entry = yield* Scope.provide(entries.use("a", open("a")), scope);

      yield* entries.drop("a", entry);
      assert.deepStrictEqual(yield* Ref.get(closed), []);

      const next = yield* request(entries, "a", open("a"));

      assert.notStrictEqual(next, entry);
      assert.strictEqual(yield* Ref.get(opened), 2);

      // A drop of an entry already replaced leaves the new one alone.
      yield* entries.drop("a", entry);
      assert.strictEqual(yield* entries.groupSize("all"), 1);

      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(yield* Ref.get(closed), ["a"]);
    }).pipe(Effect.scoped),
  );

  it.effect("closes every entry when its scope closes", () =>
    Effect.gen(function* () {
      const { closed, open } = yield* counted;
      const scope = yield* Scope.make();

      const entries = yield* Scope.provide(
        KeyEntries.make<{ readonly name: string }, never>(options),
        scope,
      );

      yield* request(entries, "a", open("a"));
      yield* request(entries, "b", open("b"));
      yield* Scope.close(scope, Exit.void);

      assert.deepStrictEqual((yield* Ref.get(closed)).toSorted(), ["a", "b"]);
    }),
  );

  it.effect("closes its scope within its closing time while an entry's close never finishes", () =>
    Effect.gen(function* () {
      const { closed, open } = yield* counted;
      const scope = yield* Scope.make();

      const entries = yield* Scope.provide(
        KeyEntries.make<{ readonly name: string }, never>(options),
        scope,
      );

      yield* request(entries, "hung", hung("hung"));
      yield* request(entries, "b", open("b"));

      const stopping = yield* Effect.forkChild(Scope.close(scope, Exit.void));

      yield* TestClock.adjust(Duration.subtract(options.closing, Duration.millis(1)));
      assert.isUndefined(stopping.pollUnsafe());

      yield* TestClock.adjust(Duration.millis(1));
      assert.deepStrictEqual(stopping.pollUnsafe(), Exit.void);
      assert.deepStrictEqual(yield* Ref.get(closed), ["b"]);
    }),
  );

  it.effect("answers a newly opened entry without waiting for the one it closes", () =>
    Effect.gen(function* () {
      const { closed, open } = yield* counted;
      const scope = yield* Scope.make();

      const entries = yield* Scope.provide(
        KeyEntries.make<{ readonly name: string }, never>(options),
        scope,
      );

      yield* request(entries, "hung", hung("hung"));
      yield* request(entries, "b", open("b"));

      const opening = yield* Effect.forkChild(request(entries, "c", open("c")));

      // Lets the opening and its request run; no time passes, so none waits on a close.
      yield* Effect.repeat(Effect.yieldNow, { times: 20 });
      assert.deepStrictEqual(opening.pollUnsafe(), Exit.succeed({ name: "c" }));
      assert.strictEqual(yield* entries.groupSize("all"), 2);
      assert.deepStrictEqual(yield* Ref.get(closed), []);

      // The hung close still runs, so stopping waits its closing time for it.
      const stopping = yield* Effect.forkChild(Scope.close(scope, Exit.void));

      yield* TestClock.adjust(options.closing);
      yield* Fiber.join(stopping);
    }),
  );
});
