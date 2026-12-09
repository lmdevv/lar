/**
 * The live entries of `/mcp`, one per API key, kept by the key's digest and never by its text.
 * Each entry owns what its opening acquired, in a scope of its own: the key's core session and its
 * MCP server. An entry lives while requests use it and for `idle` after the last one, then closes.
 * Holding at most `capacity` opened entries, and at most `group.capacity` of one group's, a newly
 * opened one closes the least recently used of its own group past that, then the least recently
 * used of all: only an opening that succeeded counts, so a key that is refused never closes
 * another's entry. A failed opening is not kept, so the next request with that key opens it again.
 *
 * Closing an entry ends its core session, which waits on the core, so it runs on a fiber of its own
 * that no request and no newly opened entry waits for. When the scope that made the entries
 * closes, it waits for every close still running for at most `closing`, and leaves the rest
 * running.
 *
 * Effect's `RcMap` and `ScopedCache` were the candidates. `RcMap` keeps a failed lookup until it
 * idles out and refuses a new key at capacity; `ScopedCache` expires an entry by age, not
 * idleness, closes it under requests still using it, and keeps an expired one open until it is
 * read. Neither hands its lookup the request that asks, so the key would have to live in the cache
 * key for as long as the entry.
 */
import { Clock, Deferred, Duration, Effect, Exit, Schedule, Scope } from "effect";

/** One digest's entry: its opening, shared by the requests that wait for it, and its lifetime. */
interface Slot<A, E> {
  readonly opened: Deferred.Deferred<A, E>;
  /** Closing it ends what the opening acquired. */
  readonly scope: Scope.Closeable;
  /** The opened entry, once its opening succeeded. */
  value: A | undefined;
  /** The requests holding the entry now. */
  holders: number;
  /** When the last holder let go, in epoch milliseconds. */
  idleSince: number;
  /** Out of the map: it closes as its last holder lets go. */
  dropped: boolean;
  /** Its scope is closed or closing. */
  closed: boolean;
  /** Done once its scope finished closing. */
  readonly ended: Deferred.Deferred<void>;
}

/** The live entries and the ways to use and drop them. */
export interface KeyEntries<A, E> {
  /**
   * The entry of `digest`, opened with `open` when none is live, held until the caller's scope
   * closes. Requests for one digest while it opens share that one opening. `open` runs in the
   * context `make` was built in, never the request's, since what it starts outlives the request.
   */
  readonly use: (
    digest: string,
    open: Effect.Effect<A, E, Scope.Scope>,
  ) => Effect.Effect<A, E, Scope.Scope>;
  /**
   * Drops `entry` when it is still `digest`'s entry, so the next request opens a new one. It
   * closes once no request holds it.
   */
  readonly drop: (digest: string, entry: A) => Effect.Effect<void>;
  /** How many entries are open now, not counting openings still running. */
  readonly size: Effect.Effect<number>;
  /** How many of `group`'s entries are open now, not counting openings still running. */
  readonly groupSize: (group: string) => Effect.Effect<number>;
}

/** How many entries to keep and how long an unused one lives. */
export interface Options<A> {
  readonly capacity: number;
  /** At most `capacity` opened entries of one group, as `of` names an entry's group. */
  readonly group?: { readonly capacity: number; readonly of: (entry: A) => string } | undefined;
  readonly idle: Duration.Duration;
  /**
   * How long the scope that made the entries waits, as it closes, for their closes to finish. A
   * close still running then goes on without it.
   */
  readonly closing: Duration.Duration;
}

/** Live entries that close with the scope `make` runs in. */
export const make = <A, E>(
  options: Options<A>,
): Effect.Effect<KeyEntries<A, E>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const base = yield* Effect.context();
    const own = yield* Effect.scope;
    // Least recently used first: every use moves its digest to the end.
    const slots = new Map<string, Slot<A, E>>();
    const idleMillis = Duration.toMillis(options.idle);

    // The entries whose close is still running.
    const closing = new Set<Slot<A, E>>();

    /**
     * Starts closing `slot` on a fiber of its own, outside every scope, so neither the caller nor
     * the entries' scope waits on a core that does not answer a sign-out.
     */
    const close = (slot: Slot<A, E>): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (slot.closed) return Effect.void;
        slot.closed = true;
        closing.add(slot);

        return Scope.close(slot.scope, Exit.void).pipe(
          Effect.ensuring(
            Effect.andThen(
              Effect.sync(() => closing.delete(slot)),
              Deferred.succeed(slot.ended, undefined),
            ),
          ),
          Effect.forkDetach({ startImmediately: true }),
          Effect.asVoid,
        );
      });

    /** Takes `slot` out of the map if it is still `digest`'s, closing it when no one holds it. */
    const dropSlot = (digest: string, slot: Slot<A, E>): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (slots.get(digest) === slot) slots.delete(digest);
        slot.dropped = true;

        return slot.holders === 0 ? close(slot) : Effect.void;
      });

    /** One holder of `slot` lets go; the last one closes it if it was dropped meanwhile. */
    const release = (slot: Slot<A, E>): Effect.Effect<void> =>
      Effect.flatMap(Clock.currentTimeMillis, (now) => {
        slot.holders -= 1;

        if (slot.holders > 0) return Effect.void;
        slot.idleSince = now;

        return slot.dropped ? close(slot) : Effect.void;
      });

    /** The entries whose opening succeeded, least recently used first. */
    const openedSlots = () =>
      [...slots].flatMap(([digest, slot]) =>
        slot.value === undefined ? [] : [{ digest, slot, value: slot.value }],
      );

    /**
     * Closes the least recently used opened entries other than `kept`, `value`'s, while its group
     * holds too many, then while all do.
     */
    const evictBeyondCapacity = (kept: string, value: A): Effect.Effect<void> =>
      Effect.suspend(() => {
        const others = openedSlots().filter(({ digest }) => digest !== kept);
        const { group } = options;

        const ownGroup =
          group === undefined
            ? []
            : others.filter((each) => group.of(each.value) === group.of(value));

        const pastGroup = ownGroup.slice(
          0,
          Math.max(0, ownGroup.length + 1 - (group?.capacity ?? Infinity)),
        );

        const rest = others.filter((each) => !pastGroup.includes(each));
        const pastAll = rest.slice(0, Math.max(0, rest.length + 1 - options.capacity));

        return Effect.forEach(
          [...pastGroup, ...pastAll],
          ({ digest, slot }) => dropSlot(digest, slot),
          { discard: true },
        );
      });

    const openSlot = (
      digest: string,
      slot: Slot<A, E>,
      open: Effect.Effect<A, E, Scope.Scope>,
    ): Effect.Effect<void> =>
      Scope.provide(open, slot.scope).pipe(
        Effect.provideContext(base),
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            if (Exit.isSuccess(exit)) {
              slot.value = exit.value;
              // Only once the key worked, so a refused key cannot close a working one's entry.
              yield* evictBeyondCapacity(digest, exit.value);
            } else {
              yield* dropSlot(digest, slot);
            }

            yield* Deferred.done(slot.opened, exit);
          }),
        ),
        Effect.ignore,
      );

    const use: KeyEntries<A, E>["use"] = (digest, open) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const caller = yield* Effect.scope;
          const now = yield* Clock.currentTimeMillis;
          const found = slots.get(digest);

          const slot: Slot<A, E> = found ?? {
            opened: Deferred.makeUnsafe<A, E>(),
            scope: Scope.makeUnsafe(),
            value: undefined,
            holders: 0,
            idleSince: now,
            dropped: false,
            closed: false,
            ended: Deferred.makeUnsafe<void>(),
          };

          slots.delete(digest);
          slots.set(digest, slot);

          if (found === undefined) {
            // In the entries' own scope, so a first request that leaves cannot cancel it, and
            // interruptible, unlike this mask, so its timeouts and a stop can.
            yield* Effect.forkIn(Effect.interruptible(openSlot(digest, slot, open)), own);
          }

          slot.holders += 1;
          yield* Scope.addFinalizer(caller, release(slot));

          return yield* restore(Deferred.await(slot.opened));
        }),
      );

    const drop: KeyEntries<A, E>["drop"] = (digest, entry) =>
      Effect.suspend(() => {
        const slot = slots.get(digest);

        return slot !== undefined && slot.value === entry ? dropSlot(digest, slot) : Effect.void;
      });

    const closeIdle = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.forEach(
        [...slots].filter(([, slot]) => slot.holders === 0 && now - slot.idleSince >= idleMillis),
        ([digest, slot]) => dropSlot(digest, slot),
        { discard: true },
      ),
    );

    yield* closeIdle.pipe(
      Effect.repeat(Schedule.spaced(Duration.millis(Math.max(1, idleMillis / 4)))),
      Effect.forkScoped,
    );

    // Every entry ends with the server. The wait is interruptible, unlike the finalizer it runs
    // in, so `closing` bounds it even while a core holds a sign-out unanswered.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const open = [...slots.values()];

        slots.clear();
        yield* Effect.forEach(open, close, { discard: true });

        const running = [...closing].map((slot) => Deferred.await(slot.ended));

        yield* Effect.interruptible(Effect.all(running, { discard: true })).pipe(
          Effect.timeoutOption(options.closing),
        );
      }),
    );

    return {
      use,
      drop,
      size: Effect.sync(() => openedSlots().length),
      groupSize: (group) =>
        Effect.sync(() => {
          const grouping = options.group;

          return grouping === undefined
            ? 0
            : openedSlots().filter(({ value }) => grouping.of(value) === group).length;
        }),
    };
  });
