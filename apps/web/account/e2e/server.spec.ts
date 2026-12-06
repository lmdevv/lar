import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { mediaEnv, startMediaServer } from "./media-server";
import type { MediaServer } from "./media-server";
import { createPerson, signIn } from "./people";
import type { Person } from "./people";
import { stackEnv } from "./stack";

const stack = stackEnv();

const env = mediaEnv();

test.skip(stack === null || env === null, "needs scripts/dev-stack.sh up");

test.describe.configure({ mode: "serial" });

const SETUP_TIMEOUT_MS = 180_000;

let media: MediaServer | undefined;

let admin: Person | undefined;

test.beforeAll(async () => {
  if (stack === null || env === null) return;

  test.setTimeout(SETUP_TIMEOUT_MS);
  media = await startMediaServer(env);
  admin = await createPerson(stack, "mateo", "admin");
});

test.afterAll(async () => {
  await media?.stop();
});

const signedIn = (): Person => {
  if (admin === undefined) throw new Error("The admin was not made");

  return admin;
};

/** Signs `person` in at `/` and waits for their home. */
const signInHome = async (page: Page, person: Person): Promise<void> => {
  await signIn(page, person);
  await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
};

test("Server shows the media server running, its GPU or CPU only, and its address", async ({
  page,
}) => {
  if (media === undefined) throw new Error("The media server did not start");

  await signInHome(page, signedIn());
  await page.goto("/admin/server");
  await expect(page.getByRole("heading", { level: 1, name: "Server" })).toBeVisible();
  await expect(page.getByText(/· media service running$/u)).toBeVisible({ timeout: 30_000 });
  // The suite's media server runs with HARDWARE_ACCELERATION=none: no GPU, CPU capabilities only.
  await expect(page.getByText("Not detected")).toBeVisible();
  await expect(page.getByText("CPU only", { exact: true })).toBeVisible();
  await expect(page.getByTitle("verified")).toBeVisible();
  await expect(page.getByText(media.url, { exact: false }).first()).toBeVisible();
});
