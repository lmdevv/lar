import { loadPassKeys, PASS_PARAM } from "@lar-media/contracts/sign-in";
import type { PassDoor, SignInProvider } from "@lar-media/contracts/sign-in";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import type { Value } from "convex/values";
import { Schema } from "effect";

import type { AssignableRole } from "../commands/scopes";
import { api, internal } from "../convex/_generated/api";
import { runFunction } from "./admin";
import type { CoreStack } from "./stack-env";
import { deploymentTicketKeysText } from "./ticket-keys";

/** A person's credentials. */
export interface Person {
  readonly username: string;
  readonly password: string;
}

/** A client signed in through `auth:signIn`, with the JWT it holds. */
export interface SignedIn {
  readonly client: ConvexHttpClient;
  readonly token: string;
  readonly refreshToken: string;
}

const Token = Schema.Struct({ token: Schema.String, refreshToken: Schema.String });

export const unique = (): string => Math.random().toString(36).slice(2, 10);

const setUps = new Map<string, Promise<void>>();

const setUpOnce = async (stack: CoreStack): Promise<void> => {
  const anonymous = new ConvexHttpClient(stack.url, { logger: false });

  if ((await anonymous.query(api.core.server.info, {})).hasOwner) return;

  const setUp = signIn(stack, "setup", {
    username: `owner-${unique()}`,
    password: `password-${unique()}`,
  });

  const outcome = await refusal(setUp);

  if (outcome !== "accepted" && outcome !== "conflict") {
    throw new Error(`Setting up the stack's owner answered ${outcome}`);
  }
};

export const ensureOwner = (stack: CoreStack): Promise<void> => {
  const setUp = setUps.get(stack.url) ?? setUpOnce(stack);

  setUps.set(stack.url, setUp);

  return setUp;
};

export const createPerson = async (
  stack: CoreStack,
  label = "person",
  role: AssignableRole = "member",
): Promise<Person> => {
  const person = { username: `${label}-${unique()}`, password: `password-${unique()}` };

  await ensureOwner(stack);
  await runFunction(
    stack,
    internal.core.accounts.host.createUser,
    { ...person, role },
    Schema.String,
  );

  return person;
};

const clientWith = (stack: CoreStack, token: string): ConvexHttpClient => {
  const client = new ConvexHttpClient(stack.url, { logger: false });

  client.setAuth(token);

  return client;
};

const Refusal = Schema.Struct({ code: Schema.String, message: Schema.String });

const decodeAnswer = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([Schema.Struct({ tokens: Token }), Refusal])),
);

const ADDRESSES = 1 << 17;

const [first = 0] = crypto.getRandomValues(new Uint32Array(1));

let clients = first % ADDRESSES;

/**
 * An address of its own for each sign-in, as the proxy in front of the server names each client:
 * the boundary limits sign-ins per address and trusts `X-Forwarded-For` from a loopback peer. The
 * addresses run through 198.18.0.0/15 from a random start, so processes rarely share one.
 */
export const newClientAddress = (): string => {
  clients = (clients + 1) % ADDRESSES;

  return `198.${String(18 + (clients >> 16))}.${String((clients >> 8) & 255)}.${String(clients & 255)}`;
};

/**
 * Posts a sign-in to the stack's boundary from `address`, as a client does, and answers its status
 * and body.
 */
export const postSignIn = async (
  stack: CoreStack,
  provider: SignInProvider,
  params: Readonly<Record<string, Value>>,
  address: string = newClientAddress(),
): Promise<{ readonly status: number; readonly text: string }> => {
  const response = await fetch(stack.signInUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": address },
    body: JSON.stringify({ provider, params }),
  });

  return { status: response.status, text: await response.text() };
};

/**
 * Signs in with a provider and its params through the stack's boundary, from an address of its
 * own; rejects as `auth:signIn` does, with a `ConvexError` holding the refusal.
 */
export const signIn = async (
  stack: CoreStack,
  provider: SignInProvider,
  params: Readonly<Record<string, Value>>,
): Promise<SignedIn> => {
  const answer = decodeAnswer((await postSignIn(stack, provider, params)).text);

  if (!("tokens" in answer)) throw new ConvexError({ code: answer.code, message: answer.message });

  return { ...answer.tokens, client: clientWith(stack, answer.tokens.token) };
};

/** Signs `person` in with their password. */
export const signInAs = (stack: CoreStack, person: Person): Promise<SignedIn> =>
  signIn(stack, "password", { username: person.username, password: person.password });

const EMPTY_TOKENS = { token: "", refreshToken: "" };

/**
 * Sends a sign-in straight to `auth:signIn` with a pass the server signed for `door`, as `/mcp`
 * redeems a key for the client that sent it there. Answers the session it opened.
 */
export const signInAt = async (
  core: CoreStack,
  door: PassDoor,
  provider: SignInProvider,
  params: Readonly<Record<string, string>>,
): Promise<SignedIn> => {
  const loaded = await loadPassKeys(deploymentTicketKeysText());

  if (!loaded.ok) throw new Error(`Unusable keys: ${loaded.error.problem}`);

  const pass = await loaded.value.sign({
    provider,
    params,
    address: newClientAddress(),
    door,
    now: Date.now(),
  });

  const { tokens } = await new ConvexHttpClient(core.url, { logger: false }).action(
    api.auth.signIn,
    { provider, params: { ...params, [PASS_PARAM]: pass } },
  );

  const { token, refreshToken } = tokens ?? EMPTY_TOKENS;

  return { client: clientWith(core, token), token, refreshToken };
};

/** The current session as `core.auth.sessions.current` answers it. */
export const whoIs = (signedIn: SignedIn) =>
  signedIn.client.query(api.core.auth.sessions.current, {});

/**
 * Resets the stack's owner password through the host mutation and signs in as them. Safe across
 * files in `test:stack` because stack tests run without file parallelism.
 */
export const claimOwner = async (
  core: CoreStack,
): Promise<{ readonly person: Person; readonly signedIn: SignedIn }> => {
  const password = `password-${unique()}`;

  await ensureOwner(core);

  const { username } = await runFunction(
    core,
    internal.core.accounts.host.resetPassword,
    { password },
    Schema.Struct({ username: Schema.String }),
  );

  const person = { username, password };

  return { person, signedIn: await signInAs(core, person) };
};

const ErrorData = Schema.Struct({ code: Schema.String });

/** The `code` a call was refused with, or `"accepted"` when it was not refused. */
export const refusal = async (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => "accepted",
    (cause: unknown) =>
      cause instanceof ConvexError
        ? Schema.decodeUnknownSync(ErrorData)(cause.data).code
        : `failed: ${String(cause)}`,
  );

export const failureOf = async (
  call: Promise<unknown>,
): Promise<{ readonly code: string; readonly message: string }> => {
  try {
    await call;
  } catch (cause) {
    if (cause instanceof ConvexError) return Schema.decodeUnknownSync(Refusal)(cause.data);

    throw cause;
  }

  throw new Error("the call was not refused");
};
