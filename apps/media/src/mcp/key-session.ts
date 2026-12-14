/**
 * One API key's session on the core, as `/mcp` holds it for the key's entry at one door: redeemed
 * once, sent straight to the core with a pass for the address that presented the key and the door
 * it came in at, its token renewed by the SDK as it runs out, asked about on every request, and
 * ended on the core when the entry closes.
 */
import { isKeySession } from "@lar-media/contracts/command-access";
import type { PassDoor } from "@lar-media/contracts/sign-in";
import type { CallError } from "@lar-media/sdk/effect";
import { Platform, TokenStorage } from "@lar-media/sdk/effect";
import type { Session } from "@lar-media/tools/command";
import type { Caller } from "@lar-media/tools/tools";
import {
  Array as Arr,
  Context,
  Duration,
  Effect,
  Layer,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import type { Scope } from "effect";

import type { Passes } from "../http/sign-in-passes.ts";
import { passedSignIn } from "../http/sign-in-passes.ts";

/**
 * How long redeeming a key, or asking the core about its session, may take before `/mcp` answers
 * 503. The core answers both in milliseconds; this bounds a core that stopped answering, well
 * inside the minutes an agent waits for a tool call.
 */
const CORE_TIMEOUT = Duration.seconds(30);

/**
 * The core refused the key or its session: unknown, revoked, expired, not a key at all, or a
 * service principal's, whose session the core will not describe.
 */
export class KeyRefused extends Schema.TaggedError<KeyRefused, { readonly brand: unique symbol }>()(
  "KeyRefused",
  {},
) {}

/**
 * The core did not answer whether the key works: unreachable, too slow, limiting, or failing.
 * `reason` is the SDK error's tag, never its message, which can quote what the core was sent.
 */
export class CoreUnavailable extends Schema.TaggedError<
  CoreUnavailable,
  { readonly brand: unique symbol }
>()("CoreUnavailable", {
  reason: Schema.String,
}) {}

/** One key's session: who it is for the tools, how they run as it, and whether it still holds. */
export interface KeySession {
  /** Identifies an MCP server with a fixed caller and tool list. */
  readonly serverId: string;
  /** The person the key belongs to. */
  readonly userId: string;
  /** The session's scopes, signed in by a key. */
  readonly caller: Caller;
  /** The session the key's tools run as. */
  readonly session: Session;
  /**
   * Whether the core still holds this session with the scopes the tools were listed for, and, for
   * a session redeemed at the guest door, whether the key may still be used from the internet. False
   * once any of that changed; the entry is then dropped, never served again.
   */
  readonly holds: Effect.Effect<boolean, CoreUnavailable>;
}

/** Where the core and the media service are, and the pass maker the redemption is signed with. */
export interface Options {
  readonly coreUrl: string;
  /** This media service's own address, where the tools send `media.*` commands. */
  readonly mediaUrl: string;
  readonly passes: Passes["Service"];
}

/** A failed call as the core not answering, named by the error's tag. */
const unavailable = (error: CallError): CoreUnavailable =>
  new CoreUnavailable({ reason: error.name });

/**
 * A sign-in's failure. The core answers `unauthenticated` for every key that does not work, and
 * `forbidden` for a pass it does not take, which is this server's pass keys and not the key, so
 * that one answers as the core not answering, as every other failure does.
 */
const signInFailure = (error: CallError): KeyRefused | CoreUnavailable =>
  Predicate.isTagged(error, "Unauthenticated") ? new KeyRefused() : unavailable(error);

/**
 * Whether the core refused to describe the session: `unauthenticated` once it ended, `forbidden`
 * for a service principal's, which runs only the core's own functions.
 */
const refusedSession = (error: CallError): boolean =>
  Predicate.isTagged(error, "Unauthenticated") || Predicate.isTagged(error, "Forbidden");

/** A failure to describe the session as the key's refusal or as the core not answering. */
const sessionFailure = (error: CallError): KeyRefused | CoreUnavailable =>
  refusedSession(error) ? new KeyRefused() : unavailable(error);

const sameScopes = (held: ReadonlyArray<string>, listed: ReadonlyArray<string>): boolean =>
  held.length === listed.length && Arr.every(held, (scope) => listed.includes(scope));

/**
 * A bearer credential `/mcp` redeems on the core: either a manual API key (`mk_...`) or an opaque
 * MCP OAuth access token (`moa_...`) bound to the door's canonical MCP resource URI.
 */
export type Credential =
  | { readonly kind: "apiKey"; readonly key: Redacted.Redacted }
  | { readonly kind: "oauth"; readonly token: Redacted.Redacted; readonly resource: string };

/**
 * Redeems `credential` into a core session, as the client at `address` would through the sign-in
 * boundary at `door`, and ends that session on the core when the scope closes. The core refuses a
 * credential at the guest door unless it may be used from the internet now, and refuses an OAuth
 * access token unless its door, canonical resource, and access deadline all hold. Fails with
 * `KeyRefused` for every refused credential, alike, and with `CoreUnavailable` when the core does
 * not say.
 */
export const redeem = (
  options: Options,
  credential: Credential,
  address: string,
  door: PassDoor,
): Effect.Effect<KeySession, KeyRefused | CoreUnavailable, Scope.Scope> =>
  Effect.gen(function* () {
    const built = yield* Layer.build(
      Platform.layer({
        url: options.coreUrl,
        connection: "http",
        storage: TokenStorage.layerMemory,
        signIn: Platform.SignInRoute.Direct({
          prepare: passedSignIn(options.passes, address, door),
        }),
      }),
    ).pipe(
      // Memory storage cannot fail, and the core's URL is the one the server started with.
      Effect.orDie,
    );

    const platform = Context.get(built, Platform.Platform);

    const signInCredentials =
      credential.kind === "apiKey"
        ? Platform.Credentials.ApiKey({ key: credential.key })
        : Platform.Credentials.McpOAuth({
            token: credential.token,
            resource: credential.resource,
          });

    yield* platform.session.signIn(signInCredentials).pipe(
      // Memory storage cannot fail.
      Effect.catchTag("TokenStorageError", Effect.die),
      Effect.mapError(signInFailure),
    );

    // The core ends the session whatever the media service does next, a refused one included; the
    // SDK waits on it for at most its own sign-out deadline, on the entry's closing fiber.
    yield* Effect.addFinalizer(() => Effect.ignore(platform.session.signOut));

    const current = yield* platform.core.auth.sessions
      .current({})
      .pipe(Effect.mapError(sessionFailure));

    /** Whether `now` is still this door's use of the session the tools were listed for. */
    const usable = (now: typeof current): boolean =>
      isKeySession(now.kind) &&
      now.sessionId === current.sessionId &&
      sameScopes(now.scopes, current.scopes) &&
      (door === "household" || now.internet);

    if (!usable(current)) return yield* new KeyRefused();

    const ask = platform.core.auth.sessions.current({}).pipe(Effect.map(usable));

    // A refusal renews the session's token at once when it can (D51), so a refusal of a token
    // that ran out is followed by one more question with the renewed token; a session the core
    // ended has signed out instead.
    const holds = ask.pipe(
      Effect.catchTag("Unauthenticated", () =>
        Effect.flatMap(platform.session.currentStatus, (status) =>
          status === "signedIn" ? ask : Effect.succeed(false),
        ),
      ),
      Effect.catchIf(refusedSession, () => Effect.succeed(false)),
      Effect.mapError(unavailable),
      Effect.timeoutOrElse({
        duration: CORE_TIMEOUT,
        orElse: () => Effect.fail(new CoreUnavailable({ reason: "Timeout" })),
      }),
    );

    // Only the core can authenticate the grant id in `moa_<id>.<secret>`. A refresh changes
    // the secret and core session, but keeps the transport while the caller's scopes match.
    const identity =
      credential.kind === "oauth"
        ? Redacted.value(credential.token).split(".", 1)[0]
        : current.sessionId;

    return {
      serverId: JSON.stringify([
        door,
        credential.kind,
        identity,
        current.userId,
        current.scopes.toSorted(),
      ]),
      userId: current.userId,
      caller: { scopes: current.scopes, viaKey: true, door },
      session: { platform, mediaUrl: options.mediaUrl },
      holds,
    };
  }).pipe(
    Effect.timeoutOrElse({
      duration: CORE_TIMEOUT,
      orElse: () => Effect.fail(new CoreUnavailable({ reason: "Timeout" })),
    }),
    Effect.withSpan("McpKeys.redeem"),
  );
