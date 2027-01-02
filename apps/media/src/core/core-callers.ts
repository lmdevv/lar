/**
 * Who calls the server's own HTTP routes (ADR 0010): the person whose core session's Convex auth
 * token arrives as a bearer token. The server asks the core with that token, through
 * `core.auth.sessions.current`, and maps the routes' access levels onto the core's scopes and
 * roles.
 */
import { Forbidden } from "@lar-media/contracts/errors";
import { UserId } from "@lar-media/contracts/ids";
import { CORE_SCOPE, type CommandAccess } from "@lar-media/contracts/scopes";
import { ConvexTransport, ProtocolError } from "@lar-media/sdk/effect";
import type { CallError } from "@lar-media/sdk/effect";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";

/** The core's answer to `core.auth.sessions.current`, as far as the server reads it. */
const CurrentSession = Schema.Struct({
  sessionId: Schema.String,
  userId: Schema.String,
  role: Schema.Literals(["owner", "admin", "member", "guest"]),
  scopes: Schema.Array(Schema.String),
  device: Schema.NullOr(Schema.Struct({ deviceId: Schema.String })),
});

const decodeCurrent = Schema.decodeUnknownEffect(CurrentSession);

const CURRENT = "core/auth/sessions:current";

/** A signed-in person calling one of the server's routes. */
export interface Caller {
  readonly sessionId?: string;
  readonly userId: UserId;
  readonly role: typeof CurrentSession.Type.role;
  /** What the session may do, as the core cuts it to the role on each call. */
  readonly scopes: ReadonlyArray<string>;
  /**
   * The device the session is on (ADR 0006), the one Connect names it by, or null for a session on
   * no device, such as an API key's.
   */
  readonly deviceId: string | null;
}

/** Whether `caller` is an owner or an admin whose session holds the core's `admin` scope. */
export const isAdmin = (caller: Caller): boolean =>
  (caller.role === "owner" || caller.role === "admin") && caller.scopes.includes("admin");

/**
 * Whether `caller` holds `access`, the access level a media command names: any session for
 * `public` and `authenticated`, the core scope `CORE_SCOPE` names for `read`, `play`, `manage`, and
 * `account`, an owner's or admin's `admin` scope for `admin`, and never `media-service`, which no
 * person holds.
 */
export const holds = (caller: Caller, access: CommandAccess): boolean =>
  access === "public" || access === "authenticated"
    ? true
    : access === "admin"
      ? isAdmin(caller)
      : access === "media-service"
        ? false
        : caller.scopes.includes(CORE_SCOPE[access]);

const refusal = (access: CommandAccess): string =>
  access === "admin"
    ? "Only an owner or an admin may do this"
    : access === "media-service"
      ? "Only the media service may do this"
      : access === "public" || access === "authenticated"
        ? "Sign in first"
        : `This session lacks the ${CORE_SCOPE[access]} scope`;

/** Checks who a bearer token belongs to and what it may do. */
export interface Interface {
  /**
   * The caller behind `bearer` when its session holds `access`. Fails with `Unauthenticated` for
   * a token the core does not accept and `Forbidden` when the session may not.
   */
  readonly authorize: (
    bearer: Redacted.Redacted,
    access: CommandAccess,
  ) => Effect.Effect<Caller, CallError>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/CoreCallers",
) {}

/** Runs a core call under the person's live session, including the core's permission checks. */
export const callAs = (
  coreUrl: string,
  bearer: Redacted.Redacted,
  ...request: Parameters<ConvexTransport.Interface["call"]>
): ReturnType<ConvexTransport.Interface["call"]> =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(ConvexTransport.layerHttp(coreUrl));
      const transport = Context.get(context, ConvexTransport.ConvexTransport);
      yield* transport.setAuth(ConvexTransport.fixedToken(Redacted.value(bearer)), Option.none());

      return yield* transport.call(...request);
    }),
  );

/** Checks callers against the core at `coreUrl`, over a connection per call that carries their token. */
export const layer = (coreUrl: string): Layer.Layer<Service> =>
  Layer.succeed(
    Service,
    Service.of({
      authorize: Effect.fn("CoreCallers.authorize")(function* (bearer, access) {
        const raw = yield* callAs(coreUrl, bearer, "query", CURRENT, {});

        const current = yield* decodeCurrent(raw).pipe(
          Effect.mapError(
            (cause) =>
              new ProtocolError({
                operation: "core.auth.sessions.current",
                message: "Protocol error in core.auth.sessions.current: unexpected session",
                cause,
              }),
          ),
        );

        const caller: Caller = {
          sessionId: current.sessionId,
          userId: UserId.make(current.userId),
          role: current.role,
          scopes: current.scopes,
          deviceId: current.device?.deviceId ?? null,
        };

        if (!holds(caller, access)) return yield* new Forbidden({ message: refusal(access) });

        return caller;
      }),
    }),
  );
