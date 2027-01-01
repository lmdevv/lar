import { Clock, Duration, Effect } from "effect";

/**
 * Runs an effect, and the fibers it forks, on a clock where a sleep of exactly one of `waits` takes
 * a tenth of its time. Every other sleep takes its own.
 */
export const hurrying = (...waits: ReadonlyArray<Duration.Input>) => {
  const chosen = new Set(waits.map((wait) => Duration.toMillis(Duration.fromInputUnsafe(wait))));

  return <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Clock.clockWith((real) =>
      Effect.provideService(self, Clock.Clock, {
        currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe(),
        currentTimeMillis: real.currentTimeMillis,
        currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
        currentTimeNanos: real.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: real.monotonicTimeNanos,
        sleep: (duration) =>
          real.sleep(
            chosen.has(Duration.toMillis(duration)) ? Duration.times(duration, 0.1) : duration,
          ),
      }),
    );
};
