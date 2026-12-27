import { expect, test } from "@playwright/test";

import { createPerson, openPlatform, signIn } from "./people";
import { managePerson } from "./people-panel";
import { stackEnv } from "./stack";

const stack = stackEnv();

test.skip(stack === null, "needs scripts/dev-stack.sh up");

test("an admin limits the room a person's photos take, and lifts the limit", async ({ page }) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "room-admin", "admin");
  const member = await createPerson(stack, "room-member", "member");
  const theirs = openPlatform(stack);

  try {
    await theirs.session.signInWithPassword(member);
    await signIn(page, admin);
    await expect(page.getByRole("heading", { name: `Hi, ${admin.username}.` })).toBeVisible();
    await page.goto("/admin");
    await managePerson(page, member.username);

    const limit = page.getByRole("textbox", { name: "Limit" });
    const save = page.getByRole("button", { name: "Save photo limit" });
    const none = page.getByRole("button", { name: "No limit" });

    await expect(limit).toHaveValue("");
    await expect(save).toBeDisabled();
    await expect(none).toHaveCount(0);

    await limit.fill("1,000");
    await expect(page.getByText("A number of GB, such as 50 or 2.5")).toBeVisible();
    await expect(save).toBeDisabled();

    await limit.fill("2.5");
    await limit.press("Enter");
    await expect(page.getByText("0 B of 2.5 GB")).toBeVisible();
    await expect(limit).toHaveValue("2.5");
    await expect(save).toBeDisabled();
    await expect(limit).toBeFocused();
    expect(await theirs.photos.vault.storage({})).toEqual({
      usedBytes: 0,
      limitBytes: 2_500_000_000,
    });

    // From a button that goes out of use, the keyboard goes on from the field.
    await limit.fill("3,5");
    await save.press("Enter");
    await expect(limit).toHaveValue("3.5");
    await expect(limit).toBeFocused();
    await none.press("Enter");
    await expect(limit).toHaveValue("");
    await expect(limit).toBeFocused();

    // A pointer leaves nothing focused.
    await limit.fill("4");
    await save.click();
    await expect(page.getByText("0 B of 4 GB")).toBeVisible();
    await expect(page.locator(":focus")).toHaveCount(0);

    await none.click();
    await expect(limit).toHaveValue("");
    await expect(none).toHaveCount(0);
    expect(await theirs.photos.vault.storage({})).toEqual({ usedBytes: 0, limitBytes: null });
  } finally {
    await theirs.dispose();
  }
});

test("a limit another admin sets shows in the field, and leaves what is typed there", async ({
  page,
}) => {
  if (stack === null) return;

  const [admin, otherAdmin, member] = await Promise.all([
    createPerson(stack, "typing-admin", "admin"),
    createPerson(stack, "other-admin", "admin"),
    createPerson(stack, "typed-member", "member"),
  ]);

  const [other, theirs] = [openPlatform(stack), openPlatform(stack)];

  try {
    await other.session.signInWithPassword(otherAdmin);
    await theirs.session.signInWithPassword(member);

    const { userId } = await theirs.core.auth.sessions.current();

    const setLimit = (bytes: number | null) =>
      other.core.accounts.photoStorage.setLimit({ userId, bytes });

    await signIn(page, admin);
    await expect(page.getByRole("heading", { name: `Hi, ${admin.username}.` })).toBeVisible();
    await page.goto("/admin");
    await managePerson(page, member.username);

    const limit = page.getByRole("textbox", { name: "Limit" });

    await expect(limit).toHaveValue("");
    await setLimit(3_000_000_000);
    await expect(limit).toHaveValue("3");

    await limit.fill("12");
    await setLimit(4_000_000_000);
    await expect(page.getByText("0 B of 4 GB")).toBeVisible();
    await expect(limit).toHaveValue("12");
    await expect(limit).toBeFocused();

    // An emptied field has nothing typed in it, and stays empty until there is a new limit.
    await limit.fill("");
    await expect(limit).toHaveValue("");
    await setLimit(5_000_000_000);
    await expect(limit).toHaveValue("5");

    await limit.fill("12");
    await limit.press("Enter");
    await expect(page.getByText("0 B of 12 GB")).toBeVisible();
    await setLimit(6_000_000_000);
    await expect(limit).toHaveValue("6");
  } finally {
    await Promise.all([other.dispose(), theirs.dispose()]);
  }
});

test("what is typed while a limit is saved stays, to be saved after it", async ({ page }) => {
  if (stack === null) return;

  const [admin, member] = await Promise.all([
    createPerson(stack, "quick-admin", "admin"),
    createPerson(stack, "quick-member", "member"),
  ]);

  const { promise: sent, resolve: send } = Promise.withResolvers<() => void>();
  let isHeld = false;

  // Keeps the first limit that is saved from the core until the test lets it go.
  await page.routeWebSocket("**/sync", (route) => {
    const core = route.connectToServer();

    route.onMessage((message) => {
      if (isHeld || !message.toString().includes("photoStorage:setLimit")) {
        core.send(message);

        return;
      }

      isHeld = true;
      send(() => core.send(message));
    });
    core.onMessage((message) => route.send(message));
  });

  await signIn(page, admin);
  await expect(page.getByRole("heading", { name: `Hi, ${admin.username}.` })).toBeVisible();
  await page.goto("/admin");
  await managePerson(page, member.username);

  const limit = page.getByRole("textbox", { name: "Limit" });
  const save = page.getByRole("button", { name: "Save photo limit" });

  await limit.fill("12");
  await limit.press("Enter");

  const letGo = await sent;

  await limit.fill("15");
  await expect(save).toBeDisabled();
  letGo();
  await expect(page.getByText("0 B of 12 GB")).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(limit).toHaveValue("15");
  await limit.press("Enter");
  await expect(page.getByText("0 B of 15 GB")).toBeVisible();
});
