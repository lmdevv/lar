import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { asOwnClient, createPerson, newSecret, openPlatform, signIn } from "./people";
import { stackEnv } from "./stack";

const stack = stackEnv();

test.skip(stack === null, "needs scripts/dev-stack.sh up");

/** Opens a link that carries a secret. A failed navigation names the URL, so its error is replaced. */
const open = async (page: Page, link: string): Promise<void> => {
  try {
    await page.goto(link);
  } catch {
    throw new Error("Opening the link failed");
  }
};

test("accepting an invite lands the new person at home", async ({ page }) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "admin", "admin");
  const platform = openPlatform(stack);

  try {
    await platform.session.signInWithPassword(admin);
    const { code } = await platform.core.accounts.invites.create({});

    const username = `sam-${Math.random().toString(36).slice(2, 8)}`;

    await open(page, `/invite#${code}`);
    await expect(page.getByRole("heading", { name: "You're invited." })).toBeVisible();
    await asOwnClient(page);
    await page.getByLabel("Username").fill(username);
    await page.getByLabel("Password", { exact: true }).fill(newSecret());
    await page.getByRole("button", { name: "Create account" }).click();

    await expect(page.getByRole("heading", { name: `Hi, ${username}.` })).toBeVisible();
  } finally {
    await platform.dispose();
  }
});

test("a sign-in invite signs its person in with one button", async ({ page }) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "admin", "admin");
  const person = await createPerson(stack, "aiko");
  const platform = openPlatform(stack);
  const own = openPlatform(stack);

  try {
    await own.session.signInWithPassword(person);
    const { userId } = await own.core.auth.sessions.current();

    await platform.session.signInWithPassword(admin);
    const { code } = await platform.core.accounts.invites.createSignIn({ userId });

    await open(page, `/invite#${code}`);
    await expect(
      page.getByRole("heading", { name: `Sign in as ${person.username}.` }),
    ).toBeVisible();
    await asOwnClient(page);
    await page.getByRole("button", { name: `Sign in as ${person.username}` }).click();

    await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
  } finally {
    await Promise.all([platform.dispose(), own.dispose()]);
  }
});

/** Opens `username`'s panel on the admin's Users page, loading more people until they show. */
const managePerson = async (page: Page, username: string): Promise<void> => {
  const manage = page.getByRole("button", { name: `Manage ${username}`, exact: true });
  const more = page.getByRole("button", { name: "Load more" });

  await expect(manage.or(more).first()).toBeVisible();

  if (await manage.isVisible()) {
    await manage.click();

    return;
  }

  // Load more waits while a page loads, so each click loads the next one.
  await more.click();
  await managePerson(page, username);
};

test("an admin's sign-in link for a person signs them in on another browser", async ({
  page,
  browser,
}) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "admin", "admin");
  const person = await createPerson(stack, "aiko");

  await signIn(page, admin);
  await expect(page).toHaveURL(/\/home$/u);
  await page.goto("/admin");
  await managePerson(page, person.username);
  await page.getByRole("button", { name: "Make a sign-in link" }).click();
  await expect(page.getByRole("img", { name: "Sign-in link as a QR code" })).toBeVisible();

  const link = (await page.getByLabel("Sign-in link", { exact: true }).textContent()) ?? "";
  const phone = await browser.newPage();

  try {
    await open(phone, link);
    await expect(
      phone.getByRole("heading", { name: `Sign in as ${person.username}.` }),
    ).toBeVisible();
    await asOwnClient(phone);
    await phone.getByRole("button", { name: `Sign in as ${person.username}` }).click();
    await expect(phone.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
  } finally {
    await phone.close();
  }
});

test("a sign-in link opened where someone else is signed in asks first, then switches person", async ({
  page,
}) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "admin", "admin");
  const person = await createPerson(stack, "bo");
  const other = await createPerson(stack, "alice");
  const platform = openPlatform(stack);
  const own = openPlatform(stack);

  try {
    await own.session.signInWithPassword(person);
    const { userId } = await own.core.auth.sessions.current();

    await platform.session.signInWithPassword(admin);
    const { code } = await platform.core.accounts.invites.createSignIn({ userId });

    await signIn(page, other);
    await expect(page.getByRole("heading", { name: `Hi, ${other.username}.` })).toBeVisible();

    await open(page, `/invite#${code}`);
    await expect(
      page.getByRole("heading", { name: `Sign in as ${person.username}?` }),
    ).toBeVisible();
    await expect(page.getByText(`This signs ${other.username} out of this browser.`)).toBeVisible();
    await page.getByRole("button", { name: `Sign in as ${person.username}` }).click();

    await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
  } finally {
    await Promise.all([platform.dispose(), own.dispose()]);
  }
});

const watchRequests = (page: Page): ReadonlyArray<string> => {
  const seen: Array<string> = [];

  page.on("request", (request) => {
    seen.push(request.url(), request.headers()["referer"] ?? "");
  });

  return seen;
};

test("an invite link keeps its code out of requests, referrers, the address, and history", async ({
  page,
  browser,
}) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "admin", "admin");

  await signIn(page, admin);
  await expect(page).toHaveURL(/\/home$/u);
  await page.goto("/admin");
  await page.getByRole("button", { name: "Create invite link" }).click();

  const link = (await page.getByLabel("Invite link", { exact: true }).textContent()) ?? "";
  const code = link.split(/[/#]/u).at(-1) ?? "";

  expect(code.startsWith("mi_"), "the admin page shows an invite link").toBe(true);

  const invitee = await browser.newPage();
  const requests = watchRequests(invitee);
  const username = `sam-${Math.random().toString(36).slice(2, 8)}`;

  try {
    await open(invitee, link);
    await expect(invitee.getByRole("heading", { name: "You're invited." })).toBeVisible();
    expect(invitee.url().includes(code), "the address holds the code after opening").toBe(false);

    await asOwnClient(invitee);
    await invitee.getByLabel("Username").fill(username);
    await invitee.getByLabel("Password", { exact: true }).fill(newSecret());
    await invitee.getByRole("button", { name: "Create account" }).click();
    await expect(invitee.getByRole("heading", { name: `Hi, ${username}.` })).toBeVisible();

    await invitee.goBack();
    expect(invitee.url().includes(code), "history holds the code").toBe(false);
    expect(
      requests.filter((sent) => sent.includes(code)).length,
      "requests carrying the code",
    ).toBe(0);
  } finally {
    await invitee.close();
  }
});

test("a reset link keeps its code out of requests, referrers, the address, and history", async ({
  page,
}) => {
  if (stack === null) return;

  const admin = await createPerson(stack, "admin", "admin");
  const person = await createPerson(stack, "aiko");
  const platform = openPlatform(stack);
  const own = openPlatform(stack);
  const requests = watchRequests(page);

  try {
    await own.session.signInWithPassword(person);
    const { userId } = await own.core.auth.sessions.current();

    await platform.session.signInWithPassword(admin);
    const { code } = await platform.core.accounts.resetLinks.create({ userId });

    await open(page, `/reset#${code}`);
    await expect(page.getByRole("heading", { name: "Set a new password." })).toBeVisible();
    expect(page.url().includes(code), "the address holds the code after opening").toBe(false);

    await page.getByLabel("New password").fill(newSecret());
    await page.getByRole("button", { name: "Set password" }).click();
    await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();

    await page.goBack();
    expect(page.url().includes(code), "history holds the code").toBe(false);
    expect(
      requests.filter((sent) => sent.includes(code)).length,
      "requests carrying the code",
    ).toBe(0);
  } finally {
    await platform.dispose();
    await own.dispose();
  }
});
