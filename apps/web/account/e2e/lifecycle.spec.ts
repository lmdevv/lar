import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { asOwnClient, createPerson, signIn } from "./people";
import type { Person } from "./people";
import { stackEnv } from "./stack";

const stack = stackEnv();

test.skip(stack === null, "needs scripts/dev-stack.sh up");

const home = (tab: Page, person: Person) =>
  expect(tab.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();

/** Opens `username`'s panel on the admin's Users page, loading more people until they show. */
const managePerson = async (page: Page, username: string): Promise<void> => {
  const people = page.getByRole("region", { name: "People" });
  const manage = people.getByRole("button", { name: `Manage ${username}`, exact: true });
  const more = people.getByRole("button", { name: "Load more", disabled: false });

  await expect(manage.or(more).first()).toBeVisible();

  if (await manage.isVisible()) {
    await manage.click();

    return;
  }

  await more.click();
  await managePerson(page, username);
};

test("an admin suspends, reactivates, and permanently deletes a member from Users, revoking sessions promptly", async ({
  page,
  browser,
}) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "life-admin", "admin");
  const peerAdmin = await createPerson(stack, "peer-admin", "admin");
  const member = await createPerson(stack, "life-member", "member");

  const memberContext = await browser.newContext();
  const memberPage = await memberContext.newPage();

  try {
    // Member signs in on a separate browser context.
    await signIn(memberPage, member);
    await home(memberPage, member);

    // Admin signs in and navigates to Admin -> Users.
    await signIn(page, admin);
    await home(page, admin);
    await page.goto("/admin");

    // Peer admin cannot demote, suspend, or delete another admin.
    await managePerson(page, peerAdmin.username);
    await expect(page.getByText("Only the server owner can demote an admin.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Make member" })).toBeHidden();
    await expect(
      page.getByText("Only the server owner can suspend, reactivate, or delete an admin."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Suspend account" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Delete account" })).toBeHidden();

    // Manage the disposable member and suspend them.
    await managePerson(page, member.username);
    await page.getByRole("button", { name: "Suspend account" }).click();
    await page.getByRole("button", { name: "Suspend", exact: true }).click();
    await expect(page.getByRole("button", { name: "Reactivate account" })).toBeVisible();
    await expect(
      page.locator("li", { hasText: member.username }).getByText("Member · Suspended"),
    ).toBeVisible();

    // Member's open browser tab is signed out reactively without reload, and password sign-in explains suspension.
    await expect(memberPage.getByLabel("Username")).toBeVisible({ timeout: 15_000 });
    await asOwnClient(memberPage);
    await memberPage.getByLabel("Username").fill(member.username);
    await memberPage.getByLabel("Password", { exact: true }).fill(member.password);
    await memberPage.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      memberPage.getByText("This account is suspended. Ask an admin to reactivate it."),
    ).toBeVisible();

    // Admin reactivates the member.
    await page.getByRole("button", { name: "Reactivate account" }).click();
    await page.getByRole("button", { name: "Reactivate", exact: true }).click();
    await expect(page.getByRole("button", { name: "Suspend account" })).toBeVisible();

    // Member can sign in again with their password.
    await signIn(memberPage, member);
    await home(memberPage, member);

    // Admin permanently deletes the member using deliberate username confirmation.
    await page.getByRole("button", { name: "Delete account" }).click();
    const deleteConfirm = page.getByLabel(`Type ${member.username} to confirm`);
    const confirmButton = page.getByRole("button", { name: "Delete permanently" });

    await expect(confirmButton).toBeDisabled();
    await deleteConfirm.fill("wrong-name");
    await expect(confirmButton).toBeDisabled();
    await deleteConfirm.fill(member.username);
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();

    await expect(page.getByRole("button", { name: `Manage ${member.username}` })).toBeHidden();

    // Deleted member's open browser tab is kicked out reactively and cannot sign in again.
    await expect(memberPage.getByLabel("Username")).toBeVisible({ timeout: 15_000 });
    await asOwnClient(memberPage);
    await memberPage.getByLabel("Username").fill(member.username);
    await memberPage.getByLabel("Password", { exact: true }).fill(member.password);
    await memberPage.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(memberPage.getByText("Wrong username or password.")).toBeVisible();
  } finally {
    await memberContext.close();
  }
});
