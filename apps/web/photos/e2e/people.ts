import { createPlatform } from "@lar-media/sdk/promise";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { ownClientFetch } from "@lar-media/sdk/testing/own-client";
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { Schema } from "effect";

import type { StackEnv } from "./stack-env";

/** A person's credentials. */
export interface Person {
  readonly username: string;
  readonly password: string;
}

const newPerson = (label: string): Person => {
  const unique = Math.random().toString(36).slice(2, 10);

  return { username: `${label}-${unique}`, password: `e2e-password-${unique}` };
};

/** A platform client from Node over its own in-memory session, signed out. */
const openPlatform = (stack: StackEnv): PlatformSdk =>
  createPlatform({
    url: stack.platformUrl,
    signInUrl: stack.signInUrl,
    signInFetch: ownClientFetch(),
    connection: "http",
  });

/** Gives a core without an owner its first one, as it refuses other people before that. */
export const ensureOwner = async (stack: StackEnv): Promise<void> => {
  const platform = openPlatform(stack);

  try {
    if (!(await platform.core.server.info()).hasOwner) {
      await platform.session.setUpOwner(newPerson("owner"));
    }
  } finally {
    await platform.dispose();
  }
};

const HostAnswer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("success"), value: Schema.Unknown }),
    Schema.Struct({ status: Schema.Literal("error"), errorMessage: Schema.String }),
  ]),
);

/** What the suite passes to the core's functions. */
type HostArgument =
  | string
  | number
  | ReadonlyArray<string>
  | ReadonlyArray<Readonly<Record<string, string | number>>>;

/**
 * Runs a function of the core with its admin key, as `lar admin` does on the server host, and reads
 * what it answers as `result`.
 */
export const runHost = async <Result extends Schema.ConstraintDecoder<unknown>>(
  stack: StackEnv,
  path: string,
  args: Readonly<Record<string, HostArgument>>,
  result: Result,
): Promise<Result["Type"]> => {
  const response = await fetch(`${stack.platformUrl}/api/function`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Convex ${stack.adminKey}` },
    body: JSON.stringify({ path, args, format: "json" }),
  });

  const text = await response.text();

  // The core gives up on a call that others keep writing over, and answers in a form of its own.
  if (!response.ok) throw new Error(`${path} failed with ${response.status}: ${text}`);

  const answer = Schema.decodeSync(HostAnswer)(text);

  if (answer.status === "error") throw new Error(`${path} failed: ${answer.errorMessage}`);

  return Schema.decodeUnknownSync(result)(answer.value);
};

/** Creates a person with the core's admin key. */
export const createPerson = async (stack: StackEnv, role: "admin" | "member"): Promise<Person> => {
  const person = newPerson("photos");

  await runHost(stack, "core/accounts/host:createUser", { ...person, role }, Schema.Unknown);

  return person;
};

/** Signs `person` in from Node over a session of its own, apart from any browser's. */
export const signInClient = async (stack: StackEnv, person: Person): Promise<PlatformSdk> => {
  const platform = openPlatform(stack);

  await platform.session.signInWithPassword(person);

  return platform;
};

/**
 * Signs `person` in at `/`, the account client, as the browser's one session (ADR 0020). It names the
 * browser as a client of its own, since sign-ins are limited per address (ADR 0007).
 */
export const signIn = async (page: Page, person: Person): Promise<void> => {
  const [high = 0, low = 0] = crypto.getRandomValues(new Uint8Array(2));
  const address = `198.18.${String(high)}.${String(low)}`;

  await page
    .context()
    .route("**/api/auth/sign-in", (route) =>
      route.continue({ headers: { ...route.request().headers(), "x-forwarded-for": address } }),
    );

  await page.goto("/");
  await page.getByLabel("Username").fill(person.username);
  await page.getByLabel("Password", { exact: true }).fill(person.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
};
