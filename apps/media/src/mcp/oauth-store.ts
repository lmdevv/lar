/** Typed access to the core's household OAuth operations, bounded by the HTTP request deadline. */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Context, Duration, Effect, Layer, Schema } from "effect";

import * as CoreSession from "../core/core-session.ts";

const STORE_TIMEOUT = Duration.seconds(30);

/** The core did not answer. Only the failure tag is safe to log. */
export class OAuthStoreUnavailable extends Schema.TaggedError<
  OAuthStoreUnavailable,
  { readonly brand: unique symbol }
>()("OAuthStoreUnavailable", {
  reason: Schema.String,
}) {}

type Operation<F extends { readonly args: Schema.Top; readonly result: Schema.Top }> = (
  args: F["args"]["Type"],
) => Effect.Effect<F["result"]["Type"], OAuthStoreUnavailable>;

/** OAuth operations available to the media service's principal. */
export interface Interface {
  readonly registerClient: Operation<typeof serverFunctions.oauthRegisterClient>;
  readonly verifyClientRedirect: Operation<typeof serverFunctions.oauthVerifyClientRedirect>;
  readonly startAuth: Operation<typeof serverFunctions.oauthStartAuth>;
  readonly exchangeCode: Operation<typeof serverFunctions.oauthExchangeCode>;
  readonly refreshGrant: Operation<typeof serverFunctions.oauthRefreshGrant>;
  readonly revokeToken: Operation<typeof serverFunctions.oauthRevokeToken>;
}

/** The store that backs MCP authorization and token issuance. */
export class OAuthStore extends Context.Service<OAuthStore, Interface>()(
  "@lar-media/server/OAuthStore",
) {}

const runCore = <A, E extends { readonly name: string }>(
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, OAuthStoreUnavailable> =>
  effect.pipe(
    Effect.mapError((error) => new OAuthStoreUnavailable({ reason: error.name })),
    Effect.timeoutOrElse({
      duration: STORE_TIMEOUT,
      orElse: () => Effect.fail(new OAuthStoreUnavailable({ reason: "Timeout" })),
    }),
  );

/** Connects the HTTP routes to the typed server functions over the media service session. */
export const coreLayer = Layer.effect(
  OAuthStore,
  Effect.gen(function* () {
    const core = yield* CoreSession.Service;

    return OAuthStore.of({
      registerClient: (args) => runCore(core.call(serverFunctions.oauthRegisterClient, args)),
      verifyClientRedirect: (args) =>
        runCore(core.call(serverFunctions.oauthVerifyClientRedirect, args)),
      startAuth: (args) => runCore(core.call(serverFunctions.oauthStartAuth, args)),
      exchangeCode: (args) => runCore(core.call(serverFunctions.oauthExchangeCode, args)),
      refreshGrant: (args) => runCore(core.call(serverFunctions.oauthRefreshGrant, args)),
      revokeToken: (args) => runCore(core.call(serverFunctions.oauthRevokeToken, args)),
    });
  }),
);
