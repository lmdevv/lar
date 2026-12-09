/**
 * Whether the admin lets agents reach `/mcp` from the internet, at the guest address (ADR 0030), as
 * the core last said. `/mcp` answers 404 at the guest door while this is false, as it did before the
 * setting existed. It only decides that 404: every request at the guest door also asks the core
 * whether its key may be used from the internet now (`KeySession.holds`), so a request the watch
 * has not caught up with yet is refused by the core instead.
 */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Context, Effect, Layer, Ref, Stream } from "effect";

import * as CoreSession from "../core/core-session.ts";

export interface Interface {
  /** Whether the setting is on, false until the core first answers. */
  readonly allowed: Effect.Effect<boolean>;
}

export class InternetAgents extends Context.Service<InternetAgents, Interface>()(
  "@lar-media/server/InternetAgents",
) {}

/** The setting as the core's `core/guests/access:agents` answers it, watched for changes. */
export const layer: Layer.Layer<InternetAgents, never, CoreSession.Service> = Layer.effect(
  InternetAgents,
  Effect.gen(function* () {
    const session = yield* CoreSession.Service;
    const allowed = yield* Ref.make(false);

    yield* session.watch(serverFunctions.internetAgents, {}).pipe(
      Stream.runForEach(({ internet }) => Ref.set(allowed, internet)),
      Effect.forkScoped,
    );

    return InternetAgents.of({ allowed: Ref.get(allowed) });
  }),
);
