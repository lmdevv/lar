import { Unauthenticated } from "@lar-media/contracts/errors";
import {
  Data,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Match,
  Option,
  Redacted,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";

import { SignInRoute } from "../auth";
import type { AuthStatus } from "../auth";
import type { ConnectionState, FunctionKind } from "../convex-transport";
import * as QueryWatch from "../query-watch";
import * as TokenStorage from "../token-storage";
import type { SharedStore } from "../shared-store";
import type { KeyValueStore } from "../token-storage";
import * as Client from "./client";
import type { Command, Id, Params, PromiseBuilder, PromiseQuery } from "./command";
import { promiseMethods } from "./generated/commands";
import type { PromiseMethods } from "./generated/commands";
import * as SavedAnswers from "./saved-answers";
import type { SaveAnswers } from "./saved-answers";
import { waitingChanges } from "./waiting-changes";
import type { WaitingChanges } from "./waiting-changes";

/** Where the platform client connects and where it keeps its session. */
export interface PlatformOptions {
  /** The platform deployment's URL. */
  readonly url: string;
  /**
   * The media server's sign-in boundary, where every sign-in goes (ADR 0007): `signInUrlFor` the
   * server's address, or `signInUrlBeside` the platform's URL in an install.
   */
  readonly signInUrl: string;
  /**
   * The `fetch` sign-ins go through; the global one when omitted. A test that signs many people in
   * from one host passes one that names each as its own client, as a proxy does.
   */
  readonly signInFetch?: typeof fetch;
  /** `websocket` (default) for apps; `http` for short-lived scripts. */
  readonly connection?: "websocket" | "http";
  /** Which command names `onConnection` counts in `pendingMutations`. Defaults to all mutations. */
  readonly countMutation?: (name: string) => boolean;
  /**
   * Where the session's tokens live: a store this client owns, or a `SharedStore` the origin's
   * clients share, such as the browser's IndexedDB (`openIndexedDb`); memory when omitted.
   */
  readonly storage?: KeyValueStore | SharedStore;
  /**
   * The key the session is stored under; `lar.session` when omitted. Clients on one origin that
   * use the same key share one sign-in (ADR 0020).
   */
  readonly storageKey?: string | undefined;
  /**
   * The queries whose answers this client saves for the next launch, which shows them until the
   * server answers, and where; nothing is saved when omitted.
   */
  readonly saved?: SaveAnswers | undefined;
}

/** A username and password to sign in with. */
export interface PlatformPassword {
  readonly username: string;
  readonly password: string;
}

/**
 * An invite code: a join invite's, as `core.accounts.invites.create` showed it once, with the
 * username and password its holder picks for a new account; or a sign-in invite's alone, as
 * `core.accounts.invites.createSignIn` showed it once, which signs its person in.
 */
export type PlatformInvite =
  | (PlatformPassword & { readonly code: string })
  | { readonly code: string; readonly username?: never; readonly password?: never };

/** A new password from a reset link code. */
export interface PlatformReset {
  /** The code `core.accounts.resetLinks.create` showed once. */
  readonly code: string;
  readonly password: string;
}

/** A guest link's code and the display name its holder gives. */
export interface PlatformGuest {
  /** The code after `/guest#`, used only for sign-in; never log or store it. */
  readonly code: string;
  readonly name: string;
}

/** What lets a person past their tile's lock, as `Credentials.Tile` describes it. */
export type PlatformTileProof =
  | { readonly kind: "password"; readonly by: Id<"users">; readonly password: string }
  | { readonly kind: "code"; readonly by: Id<"users">; readonly code: string }
  | { readonly kind: "approval"; readonly approvalId: Id<"tileApprovals"> };

/** A person's tile on a shared device, and the proof for a locked one. */
export interface PlatformTile {
  /** The shared device's code, `dv_` and its secret. */
  readonly device: string;
  readonly userId: Id<"users">;
  readonly proof?: PlatformTileProof;
}

/** A device grant and the person it signs in, as a phone's shared keychain keeps them. */
export interface PlatformGrant {
  readonly userId: Id<"users">;
  /** The grant `core.devices.deviceGrants.issue` showed, `dg_` and its secret. */
  readonly grant: string;
}

/** A device sign-in waiting for approval. */
export interface PendingDeviceSignIn {
  /** The short code the person approving types or confirms. */
  readonly userCode: string;
  /** When the server stops accepting approval, in epoch milliseconds. */
  readonly expiresAt: number;
  /**
   * Waits until the server approves, denies, or expires the code, then signs this client in.
   * Rejects with `DeviceSignInRefused` once the code is denied or expired. Aborting `signal` stops
   * the wait, which then rejects and signs nothing in.
   */
  readonly complete: (options?: { readonly signal?: AbortSignal }) => Promise<void>;
}

type Stop = () => Promise<void>;

/** The client's sign-in state and the ways to change it. */
export interface PlatformSession {
  /** The status now: `loading` until the stored session has been read. */
  readonly status: () => Promise<AuthStatus>;
  /** Calls `listener` with the current status and every change. */
  readonly onStatus: (listener: (status: AuthStatus) => void) => Stop;
  /** Signs in with a username and password. Rejects with `Unauthenticated` when refused. */
  readonly signInWithPassword: (credentials: PlatformPassword) => Promise<void>;
  /** Signs in with an API key. Rejects with `Unauthenticated` when the key is refused. */
  readonly signInWithApiKey: (key: string) => Promise<void>;
  /**
   * Creates the server's first account as its owner and signs in. Rejects with `Conflict` once the
   * server has an owner.
   */
  readonly setUpOwner: (credentials: PlatformPassword) => Promise<void>;
  /**
   * Creates an account from a join invite and signs in, or signs in as the person a sign-in invite
   * names. Rejects with `Expired` for a dead invite, and with `InvalidArgs` when the invite is of
   * the other kind.
   */
  readonly acceptInvite: (invite: PlatformInvite) => Promise<void>;
  /**
   * Sets a new password from a reset link and signs in, ending the account's other sessions and
   * keys. Rejects with `Expired` for a used or expired link.
   */
  readonly resetPassword: (reset: PlatformReset) => Promise<void>;
  /**
   * Signs in from a guest link and stores only session tokens. Rejects with `Expired` for an
   * unavailable link, `Conflict` for a full link, `InvalidArgs` for a rejected name, or
   * `RateLimited` for too many attempts.
   */
  readonly signInAsGuest: (guest: PlatformGuest) => Promise<void>;
  /** Starts a device sign-in named `clientName`, as the person approving it will see it. */
  readonly startDeviceSignIn: (clientName: string) => Promise<PendingDeviceSignIn>;
  /**
   * Opens a tile on a shared device and signs in as its person, ending the session that held the
   * device. Rejects with `Forbidden` for a locked tile without a proof that lifts the lock.
   */
  readonly openTile: (tile: PlatformTile) => Promise<void>;
  /**
   * Exchanges the device's grant for a session of this app's own; enroll the app's device next.
   * Rejects with `Unauthenticated` for a revoked, stale, or someone else's grant: ask for the
   * password then (D59).
   */
  readonly exchangeGrant: (grant: PlatformGrant) => Promise<void>;
  /** Ends the session on the server when reachable, then forgets it locally. */
  readonly signOut: () => Promise<void>;
  /**
   * The session's current auth token, for the media server's own routes as a bearer token; null
   * while signed out. Never log or store it.
   */
  readonly accessToken: () => Promise<string | null>;
  /**
   * Calls `use` once with the token `accessToken` gives, for a request to another server such as
   * the media server's own routes, under the refusal rule every platform call follows, and
   * settles as `use` does. When `use` rejects with `Unauthenticated` and the session and its
   * generation are still the ones the token belongs to, the session refreshes once first; a
   * refusal of a token the session renewed since, or of another person's, refreshes nothing.
   * `useHeldToken` uses the token already in memory when a request must start before unloading.
   * Never log or store the token.
   */
  readonly refreshOnRefusal: <A>(
    use: (token: string | null) => Promise<A>,
    useHeldToken?: boolean,
  ) => Promise<A>;
  /**
   * Counts `change`, something a person did that goes to another server such as the media
   * server, among `PlatformSdk.changes` until it settles, and answers as it does.
   */
  readonly trackChange: <A>(change: Promise<A>) => Promise<A>;
}

/** The platform client as Promises. */
export interface PlatformSdk extends PromiseMethods {
  readonly session: PlatformSession;
  /**
   * Calls `listener` with how the connection to the core stands now and on each change: whether
   * its socket is open, and since when a call has waited for its answer. Opens the connection. A
   * client over HTTP opens none and never calls it.
   */
  readonly onConnection: (listener: (state: ConnectionState) => void) => Stop;
  /**
   * The changes a person made here that wait for the server's answer: every mutation and action
   * but those the command list marks `background`. A sign-out or a change of person drops them.
   */
  readonly changes: WaitingChanges;
  /** Closes the connection and stops every watch. */
  readonly dispose: () => Promise<void>;
}

const DEFAULT_STORAGE_KEY = "lar.session";

/** A rejection of `refreshOnRefusal`'s `use` other than a refusal, carried back to its caller. */
class UseRejected extends Data.TaggedError("UseRejected")<{ readonly rejection: unknown }> {}

const tileProof = Match.type<PlatformTileProof>().pipe(
  Match.discriminatorsExhaustive("kind")({
    password: ({ by, password }) =>
      Client.TileProof.Password({ by, password: Redacted.make(password) }),
    code: ({ by, code }) => Client.TileProof.Code({ by, code: Redacted.make(code) }),
    approval: ({ approvalId }) => Client.TileProof.Approval({ approvalId }),
  }),
);

const storageLayer = (storage: KeyValueStore | SharedStore | undefined, key: string) => {
  if (storage === undefined) return TokenStorage.layerMemory;

  return "write" in storage
    ? TokenStorage.layerShared(storage)
    : TokenStorage.layerKeyValue(storage, key);
};

const savedLayer = (options: Pick<PlatformOptions, "saved" | "url">) =>
  options.saved === undefined
    ? SavedAnswers.layerNone
    : SavedAnswers.layer(options.saved, options.url, SavedAnswers.startReading(options.saved.file));

/**
 * Opens the platform client. The connection opens on the first call, and the file of saved answers
 * is read at once.
 */
export const createPlatform = (options: PlatformOptions): PlatformSdk =>
  createPlatformWithStorage({
    ...options,
    storage: storageLayer(options.storage, options.storageKey ?? DEFAULT_STORAGE_KEY),
  });

export const createPlatformWithStorage = (
  options: Omit<PlatformOptions, "storage" | "storageKey"> & Pick<Client.Options, "storage">,
): PlatformSdk => {
  const runtime = ManagedRuntime.make(
    savedLayer(options).pipe(
      Layer.provideMerge(
        Client.layer({
          url: options.url,
          connection: options.connection ?? "websocket",
          storage: options.storage,
          signIn:
            options.signInFetch === undefined
              ? SignInRoute.Boundary({ url: options.signInUrl })
              : SignInRoute.Boundary({ url: options.signInUrl, fetch: options.signInFetch }),
        }),
      ),
    ),
  );

  const withClient = <A, E>(f: (client: Client.Interface) => Effect.Effect<A, E>) =>
    runtime.runPromise(Effect.flatMap(Client.Client, f));

  const counted =
    options.countMutation === undefined
      ? null
      : { includes: options.countMutation, total: Effect.runSync(SubscriptionRef.make(0)) };

  const call =
    <Kind extends FunctionKind, Args, Result>(command: Command<Kind, Args, Result>) =>
    (...params: Params<Args>) =>
      withClient((client) => {
        const run = client.run(command, params);

        if (command.kind !== "mutation" || counted === null || !counted.includes(command.name)) {
          return run;
        }

        return Effect.acquireUseRelease(
          SubscriptionRef.update(counted.total, (n) => n + 1),
          () => run,
          () => SubscriptionRef.update(counted.total, (n) => n - 1),
        );
      });

  const changes = waitingChanges(Date.now);

  const kept = QueryWatch.keeper(runtime, QueryWatch.DEFAULT_KEEP);
  let sessionChanges: Fiber.Fiber<void, unknown> | null = null;

  /** Drops what belongs to a session once another replaces it, here or in another tab. */
  const followSessionChanges = (): void => {
    if (sessionChanges !== null) return;

    sessionChanges = runtime.runFork(
      Stream.runForEach(
        Stream.unwrap(Effect.map(Client.Client, (client) => client.session.identity)).pipe(
          Stream.drop(1),
        ),
        () =>
          Effect.sync(() => {
            kept.release();
            changes.forget();
          }),
      ),
    );
  };

  /** Counts `change` for the session it went out in: another one drops it, whoever listens. */
  const trackChange = <A>(change: Promise<A>): Promise<A> => {
    followSessionChanges();

    return changes.track(change);
  };

  const callForPerson =
    <Kind extends FunctionKind, Args, Result>(command: Command<Kind, Args, Result>) =>
    (...params: Params<Args>) => {
      const answer = call(command)(...params);

      return command.background === true ? answer : trackChange(answer);
    };

  /** Runs a session change here, then stops sharing kept answers before the caller goes on. */
  const changingSession = <A>(change: Promise<A>): Promise<A> => change.finally(kept.release);

  const signIn = (credentials: Client.Credentials): Promise<void> =>
    changingSession(withClient((client) => client.session.signIn(credentials)));

  const queryOf = <Args, Result>(
    command: Command<"query", Args, Result>,
  ): PromiseQuery<Args, Result> => {
    const group = kept.group<Result>();
    const encode = Schema.encodeUnknownOption(command.args);

    const keyInSchemaOrder = (params: Params<Args>): Option.Option<string> =>
      Option.map(encode(params[0] ?? {}), (wire) => JSON.stringify(wire));

    const openOf = (params: Params<Args>) => () =>
      QueryWatch.fromStream(
        runtime,
        Stream.unwrap(Effect.map(Client.Client, (client) => client.watch(command, params))),
      );

    const openSavedOf = (params: Params<Args>, key: string) => () =>
      QueryWatch.fromStream(
        runtime,
        Stream.unwrap(
          Effect.gen(function* () {
            const client = yield* Client.Client;
            const saved = yield* SavedAnswers.SavedAnswers;

            return Stream.tap(client.watch(command, params), (result) =>
              saved.keep(command, key, result),
            );
          }),
        ),
        Stream.unwrap(
          Effect.map(SavedAnswers.SavedAnswers, (saved) => saved.standIn(command, key)),
        ),
      );

    const watch = (...params: Params<Args>): QueryWatch.QueryWatch<Result> =>
      Option.match(keyInSchemaOrder(params), {
        onNone: openOf(params),
        onSome: (key) => {
          followSessionChanges();

          return group.watch(key, openSavedOf(params, key));
        },
      });

    const preload = (...params: Params<Args>): Promise<void> =>
      Option.match(keyInSchemaOrder(params), {
        onNone: () => QueryWatch.whenAnswered(openOf(params)()),
        onSome: (key) => {
          followSessionChanges();

          return group.preload(key, openSavedOf(params, key));
        },
      });

    return Object.assign(call(command), { watch, preload });
  };

  const builder: PromiseBuilder = {
    query: queryOf,
    mutation: callForPerson,
    action: callForPerson,
  };

  const onStatus: PlatformSession["onStatus"] = (listener) => {
    const fiber = runtime.runFork(
      Stream.runForEach(
        Stream.unwrap(Effect.map(Client.Client, (client) => client.session.status)),
        (status) => Effect.sync(() => listener(status)),
      ),
    );

    return () => Effect.runPromise(Fiber.interrupt(fiber));
  };

  const onConnection: PlatformSdk["onConnection"] = (listener) => {
    const connection = Stream.unwrap(Effect.map(Client.Client, (client) => client.connection));

    const states =
      counted === null
        ? connection
        : Stream.zipLatestWith(
            connection,
            SubscriptionRef.changes(counted.total),
            (state, pendingMutations) => ({
              ...state,
              pendingMutations,
            }),
          );

    const fiber = runtime.runFork(
      Stream.runForEach(states, (state) => Effect.sync(() => listener(state))),
    );

    return () => Effect.runPromise(Fiber.interrupt(fiber));
  };

  return {
    ...promiseMethods(builder),
    onConnection,
    changes: {
      waitingSince: changes.waitingSince,
      subscribe: (listener) => {
        followSessionChanges();

        return changes.subscribe(listener);
      },
    },
    session: {
      status: () => withClient((client) => client.session.currentStatus),
      onStatus,
      signInWithPassword: ({ username, password }) =>
        signIn(Client.Credentials.Password({ username, password: Redacted.make(password) })),
      signInWithApiKey: (key) => signIn(Client.Credentials.ApiKey({ key: Redacted.make(key) })),
      setUpOwner: ({ username, password }) =>
        signIn(Client.Credentials.Setup({ username, password: Redacted.make(password) })),
      acceptInvite: ({ code, username, password }) =>
        signIn(
          password === undefined
            ? Client.Credentials.SignInInvite({ code: Redacted.make(code) })
            : Client.Credentials.Invite({
                code: Redacted.make(code),
                username,
                password: Redacted.make(password),
              }),
        ),
      resetPassword: ({ code, password }) =>
        signIn(
          Client.Credentials.Reset({
            code: Redacted.make(code),
            password: Redacted.make(password),
          }),
        ),
      startDeviceSignIn: async (clientName) => {
        const pending = await withClient((client) => client.session.startDeviceSignIn(clientName));

        return {
          userCode: pending.userCode,
          expiresAt: pending.expiresAt,
          complete: (wait) => changingSession(runtime.runPromise(pending.complete, wait)),
        };
      },
      signInAsGuest: ({ code, name }) => {
        const guest = { code: Redacted.make(code), name };

        return changingSession(withClient((client) => client.session.signInAsGuest(guest)));
      },
      openTile: ({ device, userId, proof }) =>
        signIn(
          Client.Credentials.Tile({
            device: Redacted.make(device),
            userId,
            proof: Option.map(Option.fromUndefinedOr(proof), tileProof),
          }),
        ),
      exchangeGrant: ({ userId, grant }) =>
        signIn(Client.Credentials.Grant({ userId, grant: Redacted.make(grant) })),
      signOut: () => changingSession(withClient((client) => client.session.signOut)),
      trackChange,
      accessToken: () =>
        withClient((client) =>
          Effect.map(client.session.accessToken, (token) =>
            Option.match(token, { onNone: () => null, onSome: Redacted.value }),
          ),
        ),
      refreshOnRefusal: (use, useHeldToken) =>
        withClient((client) =>
          client.session
            .refreshOnRefusal(
              (token) =>
                Effect.tryPromise({
                  try: () =>
                    use(Option.match(token, { onNone: () => null, onSome: Redacted.value })),
                  catch: (rejection) =>
                    rejection instanceof Unauthenticated
                      ? rejection
                      : new UseRejected({ rejection }),
                }),
              useHeldToken,
            )
            .pipe(
              // Any other rejection goes back to the caller's promise as it came.
              Effect.catchTag("UseRejected", ({ rejection }) => Effect.die(rejection)),
            ),
        ),
    },
    dispose: async () => {
      kept.release();

      if (sessionChanges !== null) {
        await Effect.runPromise(Fiber.interrupt(sessionChanges));
      }

      await runtime.dispose();
    },
  };
};
