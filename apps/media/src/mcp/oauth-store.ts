/**
 * The core backing of the MCP OAuth endpoints (`oauth-routes.ts`): client registration,
 * authorization request creation, code exchange, refresh rotation, and token revocation.
 *
 * The media service talks to Convex through `CoreSession.Service` as its service principal; tests
 * provide an in-memory implementation of this interface.
 */
import type { ApiKeyId, OAuthAuthRequestId, OAuthClientId } from "@lar-media/contracts/ids";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { PassDoor } from "@lar-media/contracts/sign-in";
import { Context, Duration, Effect, Layer, Schema } from "effect";

import * as CoreSession from "../core/core-session.ts";

/** How long one OAuth store call to the core may take before answering 503. */
const STORE_TIMEOUT = Duration.seconds(30);

/**
 * The core could not answer an OAuth store operation: unreachable, timed out, or failed.
 * `reason` carries only the error tag, never raw messages or credentials.
 */
class OAuthStoreUnavailable extends Schema.TaggedError<
  OAuthStoreUnavailable,
  { readonly brand: unique symbol }
>()("OAuthStoreUnavailable", {
  reason: Schema.String,
}) {}

/** Result of dynamic public client registration. */
type RegisterClientResult =
  | {
      readonly outcome: "registered";
      readonly clientId: OAuthClientId;
      readonly name: string;
      readonly redirectUris: ReadonlyArray<string>;
      readonly applicationType: "native" | "web";
    }
  | { readonly outcome: "invalid_redirect_uri"; readonly description: string }
  | { readonly outcome: "invalid_client_metadata"; readonly description: string };

/** Result of creating a pending OAuth authorization request. */
type StartAuthResult =
  | {
      readonly outcome: "created";
      readonly requestId: OAuthAuthRequestId;
      readonly expiresAt: number;
    }
  | { readonly outcome: "invalid_client" }
  | { readonly outcome: "invalid_redirect_uri" }
  | { readonly outcome: "rate_limited" };

/** Result of exchanging an authorization code for tokens. */
type ExchangeCodeResult =
  | {
      readonly outcome: "issued";
      readonly keyId: ApiKeyId;
      readonly expiresIn: number;
      readonly scope: string;
    }
  | { readonly outcome: "invalid_grant"; readonly description: string }
  | { readonly outcome: "invalid_client"; readonly description: string };

/** Result of rotating an OAuth refresh token. */
type RefreshGrantResult =
  | {
      readonly outcome: "issued";
      readonly keyId: ApiKeyId;
      readonly expiresIn: number;
      readonly scope: string;
    }
  | { readonly outcome: "invalid_grant"; readonly description: string };

/** The core OAuth operations used by `oauth-routes.ts`. */
export interface Interface {
  /** Registers a public client on `door`. */
  readonly registerClient: (args: {
    readonly name: string;
    readonly redirectUris: ReadonlyArray<string>;
    readonly applicationType: "native" | "web";
    readonly door: PassDoor;
  }) => Effect.Effect<RegisterClientResult, OAuthStoreUnavailable>;
  /** Checks whether `clientId` exists on `door` and registered exact `redirectUri`. */
  readonly verifyClientRedirect: (args: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly door: PassDoor;
  }) => Effect.Effect<boolean, OAuthStoreUnavailable>;
  /** Creates a pending authorization request bound to exact client, callback, resource, and door. */
  readonly startAuth: (args: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly resource: string;
    readonly door: PassDoor;
    readonly codeChallenge: string;
    readonly clientState?: string | undefined;
    readonly requestedScopes: ReadonlyArray<string>;
  }) => Effect.Effect<StartAuthResult, OAuthStoreUnavailable>;
  /** Atomically exchanges an approved one-time authorization code for an OAuth grant. */
  readonly exchangeCode: (args: {
    readonly requestId: string;
    readonly codeSecretHash: string;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly resource?: string | undefined;
    readonly door: PassDoor;
    readonly codeVerifier: string;
    readonly accessTokenHash: string;
    readonly refreshTokenHash: string;
  }) => Effect.Effect<ExchangeCodeResult, OAuthStoreUnavailable>;
  /** Rotates an OAuth grant's access and refresh tokens with reuse detection. */
  readonly refreshGrant: (args: {
    readonly keyId: string;
    readonly refreshSecretHash: string;
    readonly clientId: string;
    readonly resource?: string | undefined;
    readonly door: PassDoor;
    readonly newAccessTokenHash: string;
    readonly newRefreshTokenHash: string;
  }) => Effect.Effect<RefreshGrantResult, OAuthStoreUnavailable>;
  /** Revokes an OAuth grant matching `tokenKind` and `secretHash` on `door`. */
  readonly revokeToken: (args: {
    readonly tokenKind: "access" | "refresh";
    readonly keyId: string;
    readonly secretHash: string;
    readonly clientId?: string | undefined;
    readonly door: PassDoor;
  }) => Effect.Effect<boolean, OAuthStoreUnavailable>;
}

/** OAuth persistence service tag for the media server's OAuth routes. */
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

/** Live `OAuthStore` backed by the core's `core/auth/oauth` server functions. */
export const coreLayer: Layer.Layer<OAuthStore, never, CoreSession.Service> = Layer.effect(
  OAuthStore,
  Effect.gen(function* () {
    const core = yield* CoreSession.Service;

    return OAuthStore.of({
      registerClient: (args) => runCore(core.call(serverFunctions.oauthRegisterClient, args)),
      verifyClientRedirect: (args) =>
        runCore(
          core
            .call(serverFunctions.oauthVerifyClientRedirect, args)
            .pipe(Effect.map(({ valid }) => valid)),
        ),
      startAuth: ({ clientState, ...rest }) =>
        runCore(
          core.call(
            serverFunctions.oauthStartAuth,
            clientState === undefined ? rest : { ...rest, clientState },
          ),
        ),
      exchangeCode: ({ resource, ...rest }) =>
        runCore(
          core.call(
            serverFunctions.oauthExchangeCode,
            resource === undefined ? rest : { ...rest, resource },
          ),
        ),
      refreshGrant: ({ resource, ...rest }) => {
        const params = resource === undefined ? rest : { ...rest, resource };

        return runCore(core.call(serverFunctions.oauthRefreshGrant, params));
      },
      revokeToken: ({ clientId, ...rest }) =>
        runCore(
          core
            .call(
              serverFunctions.oauthRevokeToken,
              clientId === undefined ? rest : { ...rest, clientId },
            )
            .pipe(Effect.map(({ revoked }) => revoked)),
        ),
    });
  }),
);
