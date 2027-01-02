import type { ManagedRuntime } from "effect";
import { Duration, Effect, Fiber, Option, Schedule, Stream } from "effect";

import type { CallError } from "./sdk-errors";
import { isTransient } from "./sdk-errors";

/**
 * A query's state: loading, its decoded result, or a typed failure with a way to subscribe again.
 * A query that fails after showing a result reports the failure in place of the result.
 */
export type QueryState<A> =
  | { readonly status: "loading" }
  | {
      readonly status: "success";
      readonly data: A;
      /**
       * The answer this device saved at an earlier launch, shown until the server answers
       * (`SavedAnswers`); absent for the server's answer.
       */
      readonly saved?: true;
    }
  | {
      readonly status: "error";
      readonly error: CallError;
      /** Subscribes again from `loading`, such as from a Try again button. */
      readonly retry: () => void;
    };

/** One query's state and its listeners. The query runs while at least one listener is attached. */
export interface QueryWatch<A> {
  /** Adds a listener, starting the query for the first; returns its removal. */
  readonly subscribe: (onChange: () => void) => () => void;
  /** The current state; the same object until it changes. */
  readonly getSnapshot: () => QueryState<A>;
}

const LOADING = { status: "loading" } as const;

/** A query that waits, such as one passed `"skip"`: loading, with nothing to subscribe to. */
export const skipped: QueryWatch<never> = {
  subscribe: () => () => undefined,
  getSnapshot: () => LOADING,
};

const retryTransient: Schedule.Schedule<Duration.Duration, CallError> = Schedule.exponential(
  "500 millis",
).pipe(
  Schedule.jittered,
  Schedule.upTo({ times: 4 }),
  Schedule.while(({ input }: { readonly input: CallError }) => isTransient(input)),
);

/** A saved answer, decoded when it is shown: none when it no longer decodes. */
export type StandIn<A> = () => Option.Option<A>;

/**
 * Builds a watch of `results`, run on `runtime`. Nothing runs until the first listener subscribes,
 * and the stream stops when the last one leaves.
 *
 * @param standIn - The saved answer that may show until `results` answers: some to show one, none
 *   to take it back, as when the person signed in changes.
 */
export const fromStream = <A, R>(
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
  results: Stream.Stream<A, CallError, R>,
  standIn: Stream.Stream<Option.Option<StandIn<A>>, never, R> = Stream.empty,
): QueryWatch<A> => {
  const listeners = new Set<() => void>();
  let state: QueryState<A> = LOADING;
  let running: Fiber.Fiber<void, unknown> | null = null;
  let liveAnswered = false;

  const publish = (next: QueryState<A>): void => {
    state = next;

    for (const listener of listeners) listener();
  };

  const answer = (next: QueryState<A>): void => {
    liveAnswered = true;
    publish(next);
  };

  const showSaved = (found: Option.Option<StandIn<A>>): void => {
    if (liveAnswered) return;

    const data = Option.flatMap(found, (decode) => decode());

    if (Option.isSome(data)) publish({ status: "success", data: data.value, saved: true });
    else if (state.status !== "loading") publish(LOADING);
  };

  const start = (): void => {
    running = runtime.runFork(
      Effect.gen(function* () {
        if (!liveAnswered) {
          yield* Effect.forkChild(
            Stream.runForEach(standIn, (found) => Effect.sync(() => showSaved(found))),
          );
        }

        yield* results.pipe(
          Stream.retry(retryTransient),
          Stream.runForEach((data) => Effect.sync(() => answer({ status: "success", data }))),
        );
      }).pipe(
        Effect.catch((error) => Effect.sync(() => answer({ status: "error", error, retry }))),
      ),
    );
  };

  const stop = (): void => {
    if (running === null) return;

    Effect.runFork(Fiber.interrupt(running));
    running = null;
  };

  const retry = (): void => {
    if (listeners.size === 0) return;

    stop();
    publish(LOADING);
    start();
  };

  return {
    subscribe: (onChange) => {
      const listener = (): void => onChange();

      listeners.add(listener);

      if (listeners.size === 1) {
        if (state.status === "error") publish(LOADING);
        start();
      }

      return () => {
        listeners.delete(listener);

        if (listeners.size === 0) stop();
      };
    },
    getSnapshot: () => state,
  };
};

/**
 * Resolves once `watch` has an answer, its result or a failure, following it until then; never
 * rejects. A watch the platform client keeps stays subscribed afterwards, so the screen that follows
 * the same query next, such as the one a route loader prepares, shows the answer at once.
 */
export const whenAnswered = <A>(watch: QueryWatch<A>): Promise<void> =>
  new Promise((resolve) => {
    let stop: (() => void) | null = null;

    const settle = (): void => {
      if (stop === null || watch.getSnapshot().status === "loading") return;

      stop();
      stop = null;
      resolve();
    };

    stop = watch.subscribe(settle);
    settle();
  });

/** How long the platform client keeps a query subscribed after its last listener leaves. */
export interface Keep {
  /**
   * How long a query nothing follows stays subscribed with its answer, so a screen that follows
   * it again shows the answer at once.
   */
  readonly idleFor: Duration.Input;
  /**
   * How long a failure a preload saw stays for the screen its route loader prepared, so the
   * screen shows it rather than asking again. A failure a screen saw is never kept: the next
   * caller subscribes again.
   */
  readonly failedFor: Duration.Input;
  /** How many queries may stay subscribed with nothing following them; past it the oldest stops. */
  readonly maxIdle: number;
}

/**
 * A query kept subscribed stays live, as Convex pushes its every change, but runs again on the
 * server whenever what it read changes; the bound keeps that cost small.
 */
export const DEFAULT_KEEP: Keep = { idleFor: "5 minutes", failedFor: "1 second", maxIdle: 50 };

/** One result type's shared watches, such as one command's. */
interface KeptGroup<A> {
  /** The watch of `key`, shared by every caller while it is kept; `open` makes a new one. */
  readonly watch: (key: string, open: () => QueryWatch<A>) => QueryWatch<A>;
  /**
   * Follows the watch of `key` until its first answer, as `whenAnswered` does, and hands a
   * failure to the next caller for `keep.failedFor`.
   */
  readonly preload: (key: string, open: () => QueryWatch<A>) => Promise<void>;
}

/** Watches shared by key, and kept subscribed for a while after their last listener leaves. */
export interface Keeper {
  readonly group: <A>() => KeptGroup<A>;
  /** Stops sharing every watch: idle ones stop, and followed ones stop once their listeners leave. */
  readonly release: () => void;
}

interface Entry<A> {
  readonly watch: QueryWatch<A>;
  readonly shared: QueryWatch<A>;
  /** The watch a preload follows: a failure it sees waits for the next caller. */
  readonly preloaded: QueryWatch<A>;
  readonly forget: () => void;
  listeners: number;
  keepAlive: (() => void) | null;
  expiry: Fiber.Fiber<void, unknown> | null;
  released: boolean;
  /** A preload followed it last, so its failure is handed to the next caller. */
  handsOverFailure: boolean;
}

const failed = (entry: Entry<unknown>): boolean => entry.watch.getSnapshot().status === "error";

/**
 * Shares watches by key and keeps each subscribed for `keep.idleFor` after its last listener
 * leaves, or `keep.failedFor` once it has failed.
 * Effect's `Cache` does not fit: its time to live runs from the lookup, not from the last
 * listener leaving, and a screen must read a kept answer synchronously as it renders.
 *
 * @param runtime - Runs the keep timers.
 */
export const keeper = <R>(
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
  keep: Keep,
): Keeper => {
  const idleFor = Duration.fromInputUnsafe(keep.idleFor);
  const failedFor = Duration.fromInputUnsafe(keep.failedFor);
  const shared = new Set<Entry<unknown>>();
  const idleOldestFirst = new Set<Entry<unknown>>();

  const stopExpiry = (entry: Entry<unknown>): void => {
    if (entry.expiry === null) return;

    Effect.runFork(Fiber.interrupt(entry.expiry));
    entry.expiry = null;
  };

  const dropKeepAlive = (entry: Entry<unknown>): void => {
    const { keepAlive } = entry;

    entry.keepAlive = null;
    keepAlive?.();
  };

  const release = (entry: Entry<unknown>): void => {
    if (entry.released) return;

    entry.released = true;
    entry.forget();
    shared.delete(entry);
    idleOldestFirst.delete(entry);
    stopExpiry(entry);
    dropKeepAlive(entry);
  };

  const releaseAfter = (entry: Entry<unknown>, wait: Duration.Duration): void => {
    stopExpiry(entry);
    entry.expiry = runtime.runFork(
      Effect.sleep(wait).pipe(
        Effect.andThen(
          Effect.sync(() => {
            entry.expiry = null;
            release(entry);
          }),
        ),
      ),
    );
  };

  /** Holds `entry` subscribed with nothing following it, before its last listener leaves. */
  const startIdle = (entry: Entry<unknown>): void => {
    const wait = failed(entry) ? (entry.handsOverFailure ? failedFor : Duration.zero) : idleFor;

    if (Duration.isZero(wait)) {
      release(entry);

      return;
    }

    entry.keepAlive = entry.watch.subscribe(() => {
      if (!failed(entry)) return;

      if (entry.handsOverFailure) releaseAfter(entry, failedFor);
      else release(entry);
    });
    idleOldestFirst.add(entry);
    releaseAfter(entry, wait);

    for (const oldest of idleOldestFirst) {
      if (idleOldestFirst.size <= keep.maxIdle) break;
      release(oldest);
    }
  };

  const share = <A>(watch: QueryWatch<A>, forget: () => void): Entry<A> => {
    const subscribeAs = (preload: boolean, onChange: () => void): (() => void) => {
      entry.handsOverFailure = preload;
      entry.listeners += 1;

      if (entry.listeners === 1) {
        idleOldestFirst.delete(entry);
        stopExpiry(entry);
      }

      const stop = watch.subscribe(onChange);

      dropKeepAlive(entry);

      let subscribed = true;

      return () => {
        if (!subscribed) return;

        subscribed = false;
        entry.listeners -= 1;

        if (entry.listeners === 0 && !entry.released) startIdle(entry);

        stop();
      };
    };

    const entry: Entry<A> = {
      watch,
      shared: {
        subscribe: (onChange) => subscribeAs(false, onChange),
        getSnapshot: watch.getSnapshot,
      },
      preloaded: {
        subscribe: (onChange) => subscribeAs(true, onChange),
        getSnapshot: watch.getSnapshot,
      },
      forget,
      listeners: 0,
      keepAlive: null,
      expiry: null,
      released: false,
      handsOverFailure: false,
    };

    return entry;
  };

  return {
    group: <A>(): KeptGroup<A> => {
      const entries = new Map<string, Entry<A>>();

      const entryOf = (key: string, open: () => QueryWatch<A>): Entry<A> => {
        const found = entries.get(key);

        if (found !== undefined && (!failed(found) || found.handsOverFailure)) return found;

        // A failure a screen saw: its listeners keep it, and this caller asks again.
        if (found !== undefined) release(found);

        const entry = share(open(), () => {
          if (entries.get(key) === entry) entries.delete(key);
        });

        entries.set(key, entry);
        shared.add(entry);
        // Not yet running, so it neither holds a subscription nor counts toward `maxIdle`; if
        // nothing subscribes, it is dropped after `idleFor`.
        releaseAfter(entry, idleFor);

        return entry;
      };

      return {
        watch: (key, open) => entryOf(key, open).shared,
        preload: (key, open) => whenAnswered(entryOf(key, open).preloaded),
      };
    },
    release: () => {
      for (const entry of shared) release(entry);
    },
  };
};
