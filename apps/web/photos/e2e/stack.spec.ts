import { expect, test } from "@playwright/test";

import { createPerson, ensureOwner, signIn } from "./people";
import { stackEnv } from "./stack-env";
import type { StackEnv } from "./stack-env";

const stack = stackEnv();

test.skip(stack === null, "needs the dev stack: scripts/dev-stack.sh up");

const running = (): StackEnv => {
  if (stack === null) throw new Error("The suite runs only with a stack");

  return stack;
};

test("a signed-out person is sent to sign in", async ({ page }) => {
  await page.goto("/photos/");
  await expect(page).toHaveURL("/");
  await expect(page.getByLabel("Username")).toBeVisible();
});

test("a signed-in person sees that there are no photos yet", async ({ page }) => {
  await ensureOwner(running());

  const person = await createPerson(running(), "member");

  await signIn(page, person);
  await page.goto("/photos/");
  await expect(page.getByRole("heading", { name: "No photos yet" })).toBeVisible();
  await expect(page).toHaveTitle("Lar Photos");

  await page.goto("/photos/nowhere");
  await expect(page.getByText("No photos yet")).toHaveCount(0);

  await page.getByRole("link", { name: /Lar home$/u }).click();
  await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
});
