import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { asOwnClient, createPerson, openPlatform, signIn } from "./people";
import type { Person } from "./people";
import { stackEnv } from "./stack";

const stack = stackEnv();

test.skip(stack === null, "needs scripts/dev-stack.sh up");

const signedInHome = async (page: Page, person: Person): Promise<void> => {
  await signIn(page, person);
  await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
};

test("a person sets the name they go by, sees it greet them, and clears it", async ({ page }) => {
  if (stack === null) return;

  const person = await createPerson(stack, "lucia");
  const name = page.getByRole("textbox", { name: "Name", exact: true });

  await signedInHome(page, person);
  await page.goto("/settings");
  await name.fill("Lucía Pérez");
  await page.getByRole("button", { name: "Save" }).first().click();
  await expect(page.getByRole("status")).toHaveText("Name saved.");
  await expect(page.getByRole("banner").getByText("Lucía Pérez")).toBeVisible();

  await page.goto("/home");
  await expect(page.getByRole("heading", { name: "Hi, Lucía Pérez." })).toBeVisible();

  await page.goto("/settings");
  await name.fill("");
  await page.getByRole("button", { name: "Save" }).first().click();
  await expect(page.getByRole("status")).toHaveText("Name saved.");

  await page.goto("/home");
  await expect(page.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
});

const enableSkip = async (toggle: Locator) => {
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toBeChecked();
};

test("automatic skips are opt-in and each choice saves independently", async ({ page }) => {
  if (stack === null) return;

  const person = await createPerson(stack, "aiko");

  await signedInHome(page, person);
  await page.goto("/settings");

  const intros = page.getByRole("switch", { name: "Skip intros" });
  const recaps = page.getByRole("switch", { name: "Skip recaps" });
  const credits = page.getByRole("switch", { name: "Skip credits" });
  const commercials = page.getByRole("switch", { name: "Skip commercials" });

  await enableSkip(intros);
  await enableSkip(recaps);
  await enableSkip(credits);
  await enableSkip(commercials);
  await recaps.click();
  await expect(recaps).not.toBeChecked();
  await page.reload();

  await expect(intros).toBeChecked();
  await expect(recaps).toHaveAttribute("aria-checked", "false");
  await expect(credits).toBeChecked();
  await expect(commercials).toBeChecked();
});

test("a person sees their own devices and signs another browser out", async ({ page, browser }) => {
  if (stack === null) return;

  const person = await createPerson(stack, "aiko");
  const elsewhere = await browser.newContext();
  const laptop = await elsewhere.newPage();
  const script = openPlatform(stack);

  try {
    await signedInHome(laptop, person);
    await script.session.signInWithPassword(person);
    await signedInHome(page, person);
    await page.goto("/devices");

    const list = page.getByRole("list", { name: "Signed-in devices" });

    await expect(list.getByRole("listitem")).toHaveCount(3);
    await expect(list.getByRole("listitem").first()).toContainText("Current");
    await expect(list.getByText("Password sign-in")).toBeVisible();

    const other = list.getByRole("listitem").nth(2);

    await other.getByRole("button", { name: /^Sign out/u }).click();
    await expect(other.getByRole("note")).toContainText(
      "It has to sign in again to keep watching.",
    );
    await other.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(list.getByRole("listitem")).toHaveCount(2);

    await laptop.reload();
    await expect(laptop.getByLabel("Username")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
  } finally {
    await script.dispose();
    await elsewhere.close();
  }
});

test("a person adds a device from Devices, and its sign-in link signs that device in", async ({
  page,
  browser,
}) => {
  if (stack === null) return;

  const person = await createPerson(stack, "rafa");

  await signedInHome(page, person);
  await page.goto("/devices");
  await page.getByRole("button", { name: "Add a device" }).click();
  await expect(page.getByRole("img", { name: "Sign-in link as a QR code" })).toBeVisible();

  // On a phone the link is cut off at the screen's edge, and its Copy button stays on screen.
  const copy = page.getByRole("button", { name: "Copy Sign-in link" });

  await page.setViewportSize({ width: 390, height: 844 });
  await copy.scrollIntoViewIfNeeded();
  await expect(copy).toBeInViewport({ ratio: 1 });

  const link = (await page.getByLabel("Sign-in link", { exact: true }).textContent()) ?? "";
  const phone = await browser.newPage();

  try {
    try {
      await phone.goto(link);
    } catch {
      throw new Error("Opening the link failed");
    }

    await asOwnClient(phone);
    await phone.getByRole("button", { name: `Sign in as ${person.username}` }).click();
    await expect(phone.getByRole("heading", { name: `Hi, ${person.username}.` })).toBeVisible();
    await expect(
      page.getByRole("list", { name: "Signed-in devices" }).getByRole("listitem"),
    ).toHaveCount(2);
  } finally {
    await phone.close();
  }
});

test("a person makes an API key, sees it listed with its last use but never its secret, and revokes it", async ({
  page,
}) => {
  if (stack === null) return;

  const person = await createPerson(stack, "mateo");
  const keys = page.getByRole("list", { name: "API keys" });
  const script = openPlatform(stack);

  try {
    await signedInHome(page, person);
    await page.goto("/api-keys");
    await expect(page.getByText("No API keys.")).toBeVisible();

    await page.getByRole("button", { name: "Create key" }).click();
    await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(2);
    await page.getByRole("textbox", { name: "Name" }).fill("Home Assistant");
    await page.getByRole("button", { name: "Create key" }).click();

    const secret = page.getByText(/^mk_[a-z0-9]+\.[\w-]{43}$/u);

    await expect(secret).toBeVisible();

    const key = (await secret.textContent()) ?? "";

    await expect(keys.getByRole("listitem")).toHaveCount(1);
    await expect(keys).toContainText("Home Assistant");
    await expect(keys).toContainText("Never used");
    await page.getByRole("button", { name: "Done" }).click();
    await expect(secret).toBeHidden();

    await script.session.signInWithApiKey(key);
    await expect(keys).toContainText("Last used");
    await expect(page.getByText(key.split(".")[1] ?? "")).toBeHidden();

    await keys.getByRole("button", { name: "Revoke Home Assistant" }).click();
    await keys.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(page.getByText("No API keys.")).toBeVisible();
  } finally {
    await script.dispose();
  }
});

test("a person connects an agent from API keys, with a key that holds only the scopes they chose", async ({
  page,
}) => {
  if (stack === null) return;

  const person = await createPerson(stack, "noa");
  const script = openPlatform(stack);

  try {
    await signedInHome(page, person);
    await page.goto("/api-keys");
    await page.getByRole("link", { name: "Connect an agent" }).click();
    await expect(page.getByRole("heading", { name: "Connect an agent" })).toBeVisible();

    const mcpUrl = `${stack.mediaUrl === "" ? new URL(page.url()).origin : stack.mediaUrl}/mcp`;

    const prompt = page.getByRole("status", { name: "Setup prompt" });
    const manual = page.getByText("Manual setup", { exact: true });

    await expect(page.getByRole("button", { name: "Copy Sign in" })).toBeHidden();
    await expect(prompt).toContainText(`lar auth login --server ${stack.platformUrl}`);
    await expect(prompt).toContainText("claude mcp add");
    await page.context().grantPermissions(["clipboard-write"]);
    await page.getByRole("button", { name: "Copy setup prompt" }).click();
    await expect(page.getByRole("button", { name: "Copied setup prompt" })).toBeVisible();
    await manual.click();
    await expect(page.getByLabel("Sign in", { exact: true })).toHaveText(
      `lar auth login --server ${stack.platformUrl}`,
    );
    await expect(page.getByRole("button", { name: "Copy Sign in" })).toBeVisible();

    await page.getByRole("button", { name: "Codex", exact: true }).click();
    await expect(prompt).toContainText("codex mcp add");
    await page.getByRole("button", { name: "Executor" }).click();
    await expect(page.getByLabel("MCP URL", { exact: true })).toHaveText(mcpUrl);
    await expect(page.getByText(/Connect new account/u)).toBeVisible();
    await page.getByRole("button", { name: "Codex", exact: true }).click();
    await page.getByRole("button", { name: "Home or tailnet" }).click();
    await expect(page.getByLabel("OAuth command", { exact: true })).toHaveText(
      `codex mcp add lar --url ${mcpUrl}`,
    );

    const form = page.getByRole("region", { name: "Create key" });

    await expect(form).toBeHidden();
    await page.getByText("Use an API key instead").click();
    await expect(form.getByRole("textbox", { name: "Name" })).toHaveValue("Codex");
    await form.getByRole("checkbox", { name: "Browse movies" }).click();
    await form.getByRole("checkbox", { name: "Play movies" }).click();
    await form.getByRole("checkbox", { name: "Browse music" }).click();
    await expect(page.getByLabel("Key", { exact: true })).toHaveText(
      "export LAR_MCP_KEY=mk_your_key",
    );
    await form.getByRole("button", { name: "Create key" }).click();

    const keyLine = page.getByLabel("Key", { exact: true });

    await expect(keyLine).toHaveText(/^export LAR_MCP_KEY=mk_[a-z0-9]+\.[\w-]{43}$/u);
    await expect(page.getByRole("button", { name: "Copy Key" })).toBeVisible();
    await expect(page.getByLabel("Add", { exact: true })).toHaveText(
      `codex mcp add lar --url ${mcpUrl} --bearer-token-env-var LAR_MCP_KEY`,
    );

    const key = ((await keyLine.textContent()) ?? "").replace("export LAR_MCP_KEY=", "");

    await script.session.signInWithApiKey(key);
    expect((await script.core.auth.sessions.current()).scopes).toEqual(["music:read"]);

    await page
      .getByRole("navigation", { name: "Settings" })
      .getByRole("link", { name: "API keys" })
      .click();

    const keys = page.getByRole("list", { name: "API keys" });

    await expect(keys).toContainText("Codex");
    await expect(keys).toContainText("Browse music");
    await expect(page.getByText(key.split(".")[1] ?? "")).toBeHidden();

    await page
      .getByRole("navigation", { name: "Settings" })
      .getByRole("link", { name: "Agents" })
      .click();
    await page.getByRole("button", { name: "Codex", exact: true }).click();
    await page.getByRole("button", { name: "Home or tailnet" }).click();
    await page.getByText("Use an API key instead").click();
    await expect(page.getByLabel("Key", { exact: true })).toHaveText(
      "export LAR_MCP_KEY=mk_your_key",
    );

    await page.goto("/api-keys");
    await keys.getByRole("button", { name: "Revoke Codex" }).click();
    await keys.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(page.getByText("No API keys.")).toBeVisible();
  } finally {
    await script.dispose();
  }
});
