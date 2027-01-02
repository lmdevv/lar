import { Forbidden, Unauthenticated } from "@lar-media/contracts/errors";
import { assert, describe, it } from "@effect/vitest";
import { Context, Duration, Effect, Layer, Redacted, Schedule, Schema } from "effect";

import * as CoreSession from "../core/core-session.ts";
import { core, runHost, stackPasses } from "../testing/core-stack.ts";

const Issued = Schema.Struct({ key: Schema.String });

const createService = Effect.promise(() =>
  runHost(
    "core/accounts/host:createService",
    { name: `media server ${crypto.randomUUID()}` },
    Schema.String,
  ),
);

const issueKey = (serviceId: string) =>
  Effect.promise(() => runHost("core/auth/apiKeys:issueServiceKey", { serviceId }, Issued)).pipe(
    Effect.map(({ key }) => Redacted.make(key)),
  );

const openSession = (apiKey: Redacted.Redacted) =>
  Layer.build(
    CoreSession.layer({ convexUrl: core?.url ?? "", apiKey }).pipe(Layer.provide(stackPasses)),
  ).pipe(
    Effect.map((context) => Context.get(context, CoreSession.Service)),
    Effect.orDie,
  );

const awaitStatus = (session: CoreSession.Interface, status: CoreSession.Status) =>
  session.status.pipe(
    Effect.repeat({
      until: (current) => current === status,
      schedule: Schedule.spaced("100 millis"),
    }),
    Effect.timeout(Duration.seconds(20)),
  );

const currentSession = {
  name: "core.auth.sessions.current",
  kind: "query",
  path: "core/auth/sessions:current",
  args: Schema.Struct({}),
  result: Schema.Struct({}),
} as const;

const sessionsCurrent = (session: CoreSession.Interface) =>
  session.call(currentSession, {}).pipe(Effect.flip);

describe.skipIf(core === undefined)("the server's core session", () => {
  it.live(
    "signs in with a rotated key, which ends the earlier key's session and sign-ins",
    () =>
      Effect.gen(function* () {
        const serviceId = yield* createService;
        const first = yield* issueKey(serviceId);
        const running = yield* openSession(first);

        yield* awaitStatus(running, "signed-in");

        const restarted = yield* openSession(yield* issueKey(serviceId));

        yield* awaitStatus(restarted, "signed-in");

        assert.instanceOf(yield* sessionsCurrent(running), Unauthenticated);
        assert.strictEqual(yield* running.status, "signed-out");
        assert.instanceOf(yield* sessionsCurrent(restarted), Forbidden);

        const stale = yield* openSession(first);

        yield* Effect.sleep(Duration.seconds(3));
        assert.strictEqual(yield* stale.status, "signed-out");
        assert.instanceOf(yield* sessionsCurrent(stale), Unauthenticated);
      }).pipe(Effect.scoped),
    60_000,
  );
});
