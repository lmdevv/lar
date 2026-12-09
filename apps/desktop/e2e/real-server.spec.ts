import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { APP_IDS, BRANDS } from "../src/brands";
import { connect, freshUserData, launch } from "./app";

declare global {
  interface Window {
    desktopTestMedia?: Set<HTMLMediaElement>;
  }
}

/**
 * These tests sign in to a real Lar server and play from its library, so they run only with
 * `E2E_LAR_URL`, `E2E_LAR_USER`, and `E2E_LAR_PASSWORD` set: the server's address and a person on
 * it whose libraries hold at least one movie or show and one song.
 */
const server = process.env["E2E_LAR_URL"] ?? "";

const username = process.env["E2E_LAR_USER"] ?? "";

const password = process.env["E2E_LAR_PASSWORD"] ?? "";

test.skip(
  server === "" || username === "" || password === "",
  "Set E2E_LAR_URL, E2E_LAR_USER, and E2E_LAR_PASSWORD to run against a real Lar server",
);

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "Mac",
  linux: "Linux",
  win32: "Windows",
};

/** How far the page's playing media has got, in seconds; 0 while nothing plays. */
const playedSeconds = (page: Page): Promise<number> =>
  page.evaluate(() =>
    Math.max(
      0,
      ...[...(window.desktopTestMedia ?? [])].map((media) =>
        media.paused ? 0 : media.currentTime,
      ),
    ),
  );

const signIn = async (page: Page): Promise<void> => {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
};

const PLAYS: Readonly<
  Record<(typeof APP_IDS)[number], (page: Page, origin: string) => Promise<void>>
> = {
  movies: async (page, origin) => {
    await page.goto(`${origin}/movies/movies`);
    await page.locator('main a[href*="/title/"]').first().click();
    // A title the person started before offers Resume where an unwatched one offers Play.
    await page
      .getByRole("main")
      .getByRole("link", { name: /^(?:Play|Resume)\b/u })
      .first()
      .click();
    await expect(page).toHaveURL(/\/movies\/watch\//u);
  },
  music: async (page, origin) => {
    await page.goto(`${origin}/music/songs`);

    const row = page
      .getByRole("main")
      .getByRole("row")
      .filter({ has: page.getByRole("cell") })
      .first();

    // A narrow window shows each row's Play button; a wide one shows it while the pointer is on the row.
    await row.hover();
    await row
      .getByRole("button", { name: /^Play /u })
      .filter({ visible: true })
      .first()
      .click();
    await expect(page).toHaveURL(`${origin}/music/songs`);
  },
};

for (const id of APP_IDS) {
  const brand = BRANDS[id];

  test(`${brand.name} signs in, plays from the library, and names itself on the devices page`, async () => {
    test.setTimeout(180_000);

    const app = await launch(id, freshUserData());

    await app.context().addInitScript({
      content: `
        window.desktopTestMedia = new Set();
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () {
          window.desktopTestMedia.add(this);
          return play.call(this);
        };
      `,
    });

    const page = await app.firstWindow();

    await connect(page, server);
    await signIn(page);
    await expect(page).toHaveURL(new RegExp(`${brand.path}$`, "u"), { timeout: 30_000 });

    const { origin } = new URL(page.url());

    await PLAYS[id](page, origin);
    await expect.poll(() => playedSeconds(page), { timeout: 60_000 }).toBeGreaterThan(1);

    await page.goto(`${origin}/devices`);

    const current = page
      .getByRole("list", { name: "Signed-in devices" })
      .getByRole("listitem")
      .filter({ hasText: "Current" });

    await expect(current).toContainText(`${brand.name} on ${OS_NAMES[process.platform] ?? ""}`);
    await app.close();
  });
}
