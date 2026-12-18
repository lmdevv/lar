import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Clock, Effect, Fiber, Option, Sink, Stream } from "effect";

import type * as CoreSession from "../../core/core-session.ts";
import type * as Gate from "./gate.ts";
import { RadioError } from "./source.ts";

type Access = typeof serverFunctions.radioAccess.result.Type;

/** Keep the subscription that admitted this listener for the lifetime of the HTTP response. */
export const watch = Effect.fn("Radio.watch")(function* (
  core: CoreSession.Interface,
  grant: Gate.Grant,
  stationId: string,
) {
  const [first, changes] = yield* core
    .watch(serverFunctions.radioAccess, {
      ...grant.principal,
      stationId,
    })
    .pipe(
      Stream.peel(Sink.head<Access>()),
      Effect.timeoutOrElse({
        duration: "5 seconds",
        orElse: () => Effect.fail(new RadioError({ reason: "unavailable" })),
      }),
    );

  if (Option.isNone(first)) return yield* new RadioError({ reason: "unavailable" });
  const access = first.value;

  if (
    access.state === "ended" ||
    access.endsAt <= Math.max(access.checkedAt, yield* Clock.currentTimeMillis)
  ) {
    return yield* new RadioError({ reason: "gone" });
  }

  // Timer cleanup extends access to the session deadline. Only a cancellation
  // observed before the previous deadline may keep this listener playing.
  let deadline = access.endsAt;

  const revoked = yield* Stream.make(access).pipe(
    Stream.concat(changes),
    Stream.mapEffect((next) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          if (next.state === "ended" || next.url !== access.url) return 0;

          const checkedAt = Math.max(now, next.checkedAt);

          if (deadline <= checkedAt) return 0;

          deadline = next.endsAt;

          return Math.max(0, deadline - checkedAt);
        }),
      ),
    ),
    Stream.takeUntil((remaining) => remaining === 0),
    Stream.switchMap((remaining) =>
      remaining === 0 ? Stream.make(undefined) : Stream.fromEffect(Effect.sleep(remaining)),
    ),
    Stream.runHead,
    Effect.raceFirst(grant.sessionEnded),
    Effect.forkScoped,
  );

  return {
    url: access.url,
    ended: Fiber.join(revoked),
    gone: Fiber.join(revoked).pipe(Effect.andThen(new RadioError({ reason: "gone" }))),
  };
});
