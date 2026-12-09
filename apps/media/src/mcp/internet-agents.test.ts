import { assert, describe, it } from "@effect/vitest";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Context, Deferred, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect";

import * as CoreSession from "../core/core-session.ts";
import * as InternetAgents from "./internet-agents.ts";

/** A core holding the admin's setting, which it sends once `answering` is done and on each change. */
const fakeCore = Effect.gen(function* () {
  const setting = yield* SubscriptionRef.make(false);
  const answering = yield* Deferred.make<void>();

  const session = CoreSession.Service.of({
    status: Effect.succeed("signed-in"),
    run: () => Effect.die(new Error("not used")),
    call: (fn, ..._params) => Effect.die(new Error(`not used: ${fn.name}`)),
    watch: (fn, ..._params) =>
      fn.name === serverFunctions.internetAgents.name
        ? Stream.unwrap(
            Effect.as(
              Deferred.await(answering),
              SubscriptionRef.changes(setting).pipe(
                Stream.mapEffect((internet) => Schema.decodeEffect(fn.result)({ internet })),
                Stream.orDie,
              ),
            ),
          )
        : Stream.die(new Error(`not used: ${fn.name}`)),
  });

  return { setting, answering, session };
});

/** Waits until `allowed` reads `expected`, as the watch delivers the core's answer on its own fiber. */
const until = (agents: InternetAgents.Interface, expected: boolean) =>
  agents.allowed.pipe(
    Effect.repeat({ until: (allowed) => allowed === expected }),
    Effect.timeout("5 seconds"),
  );

describe("InternetAgents", () => {
  it.live("is off until the core answers, then follows the admin's setting", () =>
    Effect.gen(function* () {
      const core = yield* fakeCore;

      const context = yield* Layer.build(
        InternetAgents.layer.pipe(Layer.provide(Layer.succeed(CoreSession.Service, core.session))),
      );

      const agents = Context.get(context, InternetAgents.InternetAgents);

      yield* SubscriptionRef.set(core.setting, true);
      assert.isFalse(yield* agents.allowed);

      yield* Deferred.succeed(core.answering, undefined);
      yield* until(agents, true);

      yield* SubscriptionRef.set(core.setting, false);
      yield* until(agents, false);
    }).pipe(Effect.scoped),
  );
});
