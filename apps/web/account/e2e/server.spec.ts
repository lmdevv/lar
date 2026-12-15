import { computeS256Challenge } from "@lar-media/contracts/mcp-oauth";
import { createMediaServer } from "@lar-media/sdk/promise";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { Schema } from "effect";

import { mediaEnv, startMediaServer } from "./media-server";
import type { MediaServer } from "./media-server";
import { createPerson, openPlatform, setGuestAddress, signIn } from "./people";
import type { Person } from "./people";
import { stackEnv } from "./stack";

const stack = stackEnv();

const env = mediaEnv();

test.skip(stack === null || env === null, "needs scripts/dev-stack.sh up");

test.describe.configure({ mode: "serial" });

const SETUP_TIMEOUT_MS = 180_000;

const BACKUP_TIMEOUT_MS = 120_000;

const run = Date.now().toString(36);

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

test("a signed-out person signs in and approves the requested MCP permissions", async ({
  page,
  request,
}) => {
  if (media === undefined) throw new Error("The media server did not start");

  const callback = "http://127.0.0.1:41234/api/oauth/callback";

  const registration = await request.post(`${media.url}/api/oauth/register`, {
    data: {
      client_name: "Executor",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
    },
  });

  expect(registration.status()).toBe(201);

  const client = Schema.decodeUnknownSync(Schema.Struct({ client_id: Schema.String }))(
    await registration.json(),
  );

  const response = await request.get(`${media.url}/api/oauth/authorize`, {
    maxRedirects: 0,
    params: {
      client_id: client.client_id,
      redirect_uri: callback,
      response_type: "code",
      scope: "mcp music:read",
      resource: `${media.url}/mcp`,
      code_challenge: await computeS256Challenge("a".repeat(43)),
      code_challenge_method: "S256",
      state: "return-to-executor",
    },
  });

  expect(response.status()).toBe(302);
  const approval = new URL(response.headers()["location"] ?? "");

  await page.route(`${callback}**`, (route) => route.fulfill({ body: "Connected" }));
  await signIn(page, signedIn(), approval.pathname + approval.search);
  await expect(page.getByRole("heading", { name: /Executor wants MCP access/u })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Browse music" })).toBeChecked();
  await expect(page.getByRole("checkbox")).toHaveCount(1);
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await page.waitForURL(`${callback}**`);

  const returned = new URL(page.url());

  expect(returned.searchParams.get("state")).toBe("return-to-executor");
  expect(returned.searchParams.has("code")).toBe(true);
});

test("Executor Cloud copies only the public setup prompt, even with a new API key on screen", async ({
  page,
}) => {
  if (stack === null) return;

  const platform = openPlatform(stack);
  const guest = "https://guest.example.test";

  try {
    await platform.session.signInWithPassword(signedIn());
    const current = await platform.core.server.agents.status();
    test.skip(current.address !== null, "needs a stack without a configured guest address");

    await setGuestAddress(stack, guest);

    try {
      await signInHome(page, signedIn());
      await page.goto("/agents");
      await page.getByRole("button", { name: "Executor", exact: true }).click();
      await page.getByRole("button", { name: "Executor Cloud" }).click();
      await expect(page.getByText(/Allow agents from the internet/u)).toBeVisible();
      await platform.core.server.agents.configure({ internet: true });

      const prompt = page.getByRole("status", { name: "Setup prompt" });
      await expect(prompt).toContainText(`${guest}/mcp`);
      const expected = await prompt.textContent();
      const form = page.getByRole("region", { name: "Create key" });
      const create = form.getByRole("button", { name: "Create key" });
      await expect(create).toBeDisabled();
      await form.getByRole("switch", { name: "From the internet" }).click();
      await create.click();
      await expect(page.getByRole("button", { name: "Copy API key" })).toBeVisible();
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.getByRole("button", { name: "Copy setup prompt" }).click();
      await expect(page.getByRole("button", { name: "Copied setup prompt" })).toBeVisible();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied === expected && !copied.includes("mk_")).toBe(true);
      await platform.core.server.agents.configure({ internet: false });
      await expect(prompt).toBeHidden();
    } finally {
      await setGuestAddress(stack, null);
    }
  } finally {
    await platform.dispose();
  }
});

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

test("an admin backs up now, sees it listed, and asks before restoring", async ({ page }) => {
  if (stack === null) return;

  test.setTimeout(BACKUP_TIMEOUT_MS + 60_000);

  const person = signedIn();
  const platform = openPlatform(stack);

  try {
    await platform.session.signInWithPassword(person);

    const listed = async () =>
      (
        await platform.core.server.backups.list({
          paginationOpts: { numItems: 100, cursor: null },
        })
      ).page;

    const before = new Set((await listed()).map((backup) => backup.id));

    await signInHome(page, person);
    await page.goto("/admin/backups");
    await expect(page.getByRole("heading", { level: 1, name: "Backups" })).toBeVisible();
    await page.getByRole("button", { name: "Back up now" }).click();

    await expect(
      page.getByRole("button", { name: /^(Backup queued|Backing up…)$/u }),
    ).toBeDisabled();

    const recorded = async () =>
      (await listed()).find((backup) => !before.has(backup.id) && backup.trigger === "manual") ??
      null;

    await expect.poll(recorded, { timeout: BACKUP_TIMEOUT_MS }).not.toBeNull();

    const archive = await recorded();

    if (archive === null) throw new Error("The backup recorded no archive");

    expect(archive.fileName).toMatch(/^media-manual-.*\.zip$/u);

    const row = page
      .getByRole("list", { name: "Backups" })
      .getByRole("listitem")
      .filter({ hasText: archive.fileName });

    await expect(row).toContainText("Manual");
    await expect(row).toContainText("today");
    await expect(page.getByRole("button", { name: "Back up now" })).toBeEnabled();

    await row.getByRole("button", { name: /^Restore / }).click();

    const confirm = row.getByRole("note");

    await expect(confirm).toContainText(
      "is replaced, everyone signs in again while the server restarts, and agents from the internet go off.",
    );
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden();
    await expect(row.getByRole("button", { name: /^Restore / })).toBeVisible();
  } finally {
    await platform.dispose();
  }
});

const decodeLine = Schema.decodeUnknownSync(
  Schema.Struct({
    app: Schema.String,
    kind: Schema.String,
    route: Schema.String,
    errorMessage: Schema.String,
  }),
);

/** The apps' error reports in the retained log, as an admin reads them. */
const keptErrors = async (platform: PlatformSdk) => {
  if (media === undefined) throw new Error("The media server did not start");

  const server = createMediaServer({ url: media.url, accessToken: platform.session.accessToken });
  const { records } = await server.run("diagnostics.logs", { grep: "Client.error" });

  return records.map(({ annotations }) => decodeLine(annotations));
};

/** Throws `message` from a timer on `page`, where nothing catches it. */
const throwOn = (page: Page, message: string) =>
  page.evaluate((text) => {
    setTimeout(() => {
      throw new Error(text);
    });
  }, message);

test("an error the account app's page threw reaches the server's log, named account, with no link secret", async ({
  browser,
  page,
}) => {
  if (stack === null) return;

  const secret = `InviteSecret${run}`;
  const deviceCode = "WDJBMJHT";
  const signedOut = await browser.newContext();
  const stranger = await signedOut.newPage();
  const strangerReports: Array<string> = [];
  const platform = openPlatform(stack);

  stranger.on("request", (request) => {
    if (request.url().includes("/api/client-errors")) strangerReports.push(request.url());
  });

  try {
    await platform.session.signInWithPassword(signedIn());

    await stranger.goto("/");
    await expect(stranger.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    await throwOn(stranger, `account-signed-out-${run}`);

    const mine = async () =>
      (await keptErrors(platform))
        .filter(({ errorMessage }) => errorMessage.endsWith(run))
        .map(({ app, kind, route, errorMessage }) => `${app} ${kind} ${route} ${errorMessage}`);

    await signInHome(page, signedIn());
    await page.goto(`/invite#${secret}`);
    await expect(page).toHaveURL(/\/invite$/u);
    await throwOn(page, `account-invite-${run}`);
    // Loading the next page drops a report the page has not sent yet, so this one lands first.
    await expect.poll(mine).toContain(`account uncaught /invite account-invite-${run}`);
    await page.goto(`/device?code=${deviceCode}`);
    await expect(page.getByRole("heading", { name: "Approve a device" })).toBeVisible();
    await throwOn(page, `account-device-${run}`);

    await expect
      .poll(mine)
      .toEqual(
        expect.arrayContaining([
          `account uncaught /invite account-invite-${run}`,
          `account uncaught /device account-device-${run}`,
        ]),
      );

    const lines = JSON.stringify(await keptErrors(platform));

    expect(await mine()).toHaveLength(2);
    expect(lines).not.toContain(secret);
    expect(lines).not.toContain(deviceCode.slice(0, 4));
    expect(strangerReports).toStrictEqual([]);
  } finally {
    await platform.dispose();
    await signedOut.close();
  }
});
