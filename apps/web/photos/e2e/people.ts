import { createPlatform } from "@lar-media/sdk/promise";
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

/** Gives a core without an owner its first one, as it refuses other people before that. */
export const ensureOwner = async (stack: StackEnv): Promise<void> => {
  const platform = createPlatform({
    url: stack.platformUrl,
    signInUrl: stack.signInUrl,
    signInFetch: ownClientFetch(),
    connection: "http",
  });

  try {
    if (!(await platform.core.server.info()).hasOwner) {
      await platform.session.setUpOwner(newPerson("owner"));
    }
  } finally {
    await platform.dispose();
  }
};

const HostAnswer = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Literals(["success", "error"]),
    errorMessage: Schema.optionalKey(Schema.String),
  }),
);

/** Creates a person with the core's admin key, as `lar admin` does on the server host. */
export const createPerson = async (stack: StackEnv, role: "admin" | "member"): Promise<Person> => {
  const person = newPerson("photos");
  const path = "core/accounts/host:createUser";

  const response = await fetch(`${stack.platformUrl}/api/function`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Convex ${stack.adminKey}` },
    body: JSON.stringify({ path, args: { ...person, role }, format: "json" }),
  });

  const answer = Schema.decodeSync(HostAnswer)(await response.text());

  if (answer.status !== "success") {
    throw new Error(`${path} failed: ${answer.errorMessage ?? String(response.status)}`);
  }

  return person;
};

/** Signs `person` in at `/`, the account client, as the browser's one session (ADR 0020). */
export const signIn = async (page: Page, person: Person): Promise<void> => {
  await page.goto("/");
  await page.getByLabel("Username").fill(person.username);
  await page.getByLabel("Password", { exact: true }).fill(person.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
};
