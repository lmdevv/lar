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

  if (access.state === "ended" || access.endsAt <= (yield* Clock.currentTimeMillis)) {
    return yield* new RadioError({ reason: "gone" });
  }

  const ended = (next: Access) => next.state === "ended" || next.url !== access.url;

  const revoked = yield* Stream.make(access).pipe(
    Stream.concat(changes),
    Stream.takeUntil(ended),
    Stream.switchMap((next) =>
      next.state === "ended" || next.url !== access.url
        ? Stream.make(undefined)
        : Stream.fromEffect(
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => Effect.sleep(Math.max(0, next.endsAt - now))),
            ),
          ),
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
