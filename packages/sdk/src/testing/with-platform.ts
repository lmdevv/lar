import { Context, Effect, Layer } from "effect";
import type { Scope } from "effect";

import * as Platform from "../platform/platform";
import * as TokenStorage from "../token-storage";
import * as FakeConvex from "./fake-convex";

/** Runs `body` against a fake Convex server with an in-memory platform client. */
export const withPlatform = <A, E>(
  body: (
    platform: Platform.Interface,
    fake: FakeConvex.FakeConvex,
  ) => Effect.Effect<A, E, Scope.Scope>,
  connection: Platform.Options["connection"] = "http",
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* FakeConvex.make;

        const context = yield* Layer.build(
          Platform.layer({
            url: fake.url,
            connection,
            storage: TokenStorage.layerMemory,
            signIn: Platform.SignInRoute.Boundary({ url: fake.signInUrl }),
          }),
        );

        return yield* body(Context.get(context, Platform.Platform), fake);
      }),
    ),
  );
